"""Prepare an isolated optional ASR environment; leave the system Python alone."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent


def main():
    os.environ.setdefault("UV_CACHE_DIR", str(ROOT / ".cache" / "uv"))
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--download", action="store_true", help="Also cache the pinned ASR and alignment weights")
    parser.add_argument("--check-only", action="store_true", help="Check an environment already installed")
    args = parser.parse_args()
    environment = ROOT / ".cache" / "asr-venv"
    executable = Path(os.environ.get("KIKO_ASR_PYTHON", str(environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))))
    if not args.check_only:
        uv = shutil.which("uv")
        if not uv:
            raise SystemExit("请先安装 uv（python -m pip install uv），然后重新运行本命令。")
        if not executable.exists():
            if "KIKO_ASR_PYTHON" in os.environ:
                raise SystemExit("KIKO_ASR_PYTHON 指定的解释器不存在。")
            subprocess.run([uv, "venv", "--python", "3.12", str(environment)], check=True, cwd=ROOT)
        subprocess.run([uv, "pip", "sync", "--python", str(executable), "backend/requirements-asr.lock",
                        "--extra-index-url", "https://download.pytorch.org/whl/cpu",
                        "--index-strategy", "unsafe-best-match"], check=True, cwd=ROOT)
    command = [str(executable), "-m", "backend.asr_worker", "--download" if args.download else "--probe"]
    result = subprocess.run(command, cwd=ROOT, check=True, text=True, encoding="utf-8", stdout=subprocess.PIPE,
                            env={**os.environ, "PYTHONUTF8": "1"})
    marker = json.loads(result.stdout)
    (ROOT / ".cache").mkdir(exist_ok=True)
    (ROOT / ".cache" / "asr-runtime.json").write_text(json.dumps(marker, ensure_ascii=False, indent=2), encoding="utf-8")
    print("新模型运行环境已就绪。" + ("权重已缓存。" if args.download else "识别时优先使用缓存，缺失的权重将按需下载。"))


if __name__ == "__main__":
    main()
