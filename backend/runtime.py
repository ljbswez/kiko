"""Manage the optional Python runtime without blocking health checks on imports."""

import atexit
import json
import os
from pathlib import Path
import subprocess
from backend.config import distribution, log_dir

ROOT = Path(__file__).resolve().parent.parent
MARKER = Path(os.environ.get("KIKO_ASR_MARKER", ROOT / ".cache" / "asr-runtime.json"))
_process = None
_log = None


def worker_python():
    default = ROOT / ".cache" / "asr-venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    return Path(os.environ.get("KIKO_ASR_PYTHON", str(default))).resolve()


def runtime_status():
    executable = worker_python()
    try:
        marker = json.loads(MARKER.read_text(encoding="utf-8"))
        marked_python = Path(marker["python"])
        if not marked_python.is_absolute():
            marked_python = MARKER.parent / marked_python
        ready = marker.get("ok") and marked_python.resolve() == executable and executable.is_file()
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        ready = False
        marker = {}
    error = ("高级运行环境缺失或不完整，请重新解压完整的 Kiko 便携包。" if distribution() == "portable" else
             "新模型运行环境未准备好，请运行 python backend/setup_asr.py")
    return {"available": bool(ready), "python": str(executable), "versions": marker.get("versions", {}),
            "setup": "python backend/setup_asr.py",
            "error": "" if ready else error}


def stop_worker():
    global _process, _log
    if _process is not None:
        _process.terminate()
        try:
            _process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            _process.kill()
            _process.wait()
        _process = None
    if _log is not None:
        _log.close()
        _log = None


def run_worker(request):
    global _process, _log
    status = runtime_status()
    if not status["available"]:
        raise RuntimeError(status["error"])
    if _process is None or _process.poll() is not None:
        stop_worker()
        log_path = log_dir() / "asr-worker.log"
        _log = log_path.open("a", encoding="utf-8")
        # Ignore a parent interpreter's PYTHONHOME/PYTHONPATH across Python versions.
        worker_env = {key: value for key, value in os.environ.items() if key.upper() not in ("PYTHONHOME", "PYTHONPATH")}
        _process = subprocess.Popen([str(worker_python()), "-u", "-m", "backend.asr_worker"], cwd=ROOT,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=_log,
                                    text=True, encoding="utf-8", env={**worker_env, "PYTHONUTF8": "1", "PYTHONNOUSERSITE": "1"},
                                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    _process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
    _process.stdin.flush()
    line = _process.stdout.readline()
    if not line:
        stop_worker()
        raise RuntimeError(f"新模型工作进程已退出，请检查 {log_dir() / 'asr-worker.log'}。")
    response = json.loads(line)
    if not response["ok"]:
        raise RuntimeError(response["error"])
    return response["result"]


atexit.register(stop_worker)
