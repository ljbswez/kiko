"""Production entry point used by Kiko.exe. No Node or system Python required."""

import json
import os
from pathlib import Path
import socket
import sys
import urllib.error
import urllib.request

from backend.config import ROOT, VERSION, data_dir, log_dir

HOST = "127.0.0.1"
PORT = 18787
URL = f"http://{HOST}:{PORT}"


def existing_instance(url=URL):
    try:
        # Loopback discovery must not pass through an HTTP proxy.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(url + "/__kiko", timeout=2) as response:
            info = json.load(response)
        return info.get("app") == "kiko" and info.get("version") == VERSION and info.get("distribution") == "portable"
    except (OSError, ValueError, urllib.error.URLError):
        return False


def bind_socket(port=PORT):
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        listener.bind((HOST, port))
        listener.listen(128)
        return listener
    except OSError:
        listener.close()
        raise RuntimeError(f"端口 {port} 已被占用。请关闭另一版本的 Kiko 或占用程序后重试；访问地址不会自动改变。")


def configure_environment():
    os.environ["KIKO_DISTRIBUTION"] = "portable"
    os.environ.setdefault("KIKO_DEV_ORIGINS", "")
    os.environ.setdefault("KIKO_DATA_DIR", str(data_dir()))
    os.environ.setdefault("KIKO_MODEL_DIR", str(data_dir() / "models"))
    os.environ.setdefault("HF_HOME", str(data_dir() / "huggingface"))
    os.environ.setdefault("NUMBA_CACHE_DIR", str(data_dir() / "cache" / "numba"))
    os.environ.setdefault("TORCH_HOME", str(data_dir() / "cache" / "torch"))
    os.environ.setdefault("XDG_CACHE_HOME", str(data_dir() / "cache"))
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    os.environ["KIKO_ASR_PYTHON"] = str(ROOT / "runtime" / "asr" / "python.exe")
    os.environ["KIKO_ASR_MARKER"] = str(ROOT / "runtime" / "asr" / "runtime.json")
    os.environ["PYTHONUTF8"] = "1"
    os.environ["PYTHONNOUSERSITE"] = "1"


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    configure_environment()
    if existing_instance():
        print("KIKO_REUSED " + URL, flush=True)
        return
    if not (ROOT / "dist" / "index.html").is_file():
        raise RuntimeError("程序文件不完整，请重新解压完整的 Kiko ZIP。")
    listener = bind_socket()
    try:
        import uvicorn
        from backend.runtime import stop_worker
        from backend.server import app

        @app.on_event("startup")
        async def ready():
            print("KIKO_READY " + URL, flush=True)

        @app.on_event("shutdown")
        async def cleanup():
            stop_worker()

        log = log_dir() / "server.log"
        print("KIKO_LOG " + str(log), flush=True)
        # Keep only protocol lines on stdout; native and uvicorn output goes to the user log.
        with log.open("a", encoding="utf-8", buffering=1) as output:
            original_stderr = sys.stderr
            sys.stderr = output
            try:
                config = uvicorn.Config(app, host=HOST, port=PORT, log_level="info", access_log=False)
                uvicorn.Server(config).run(sockets=[listener])
            finally:
                sys.stderr = original_stderr
    finally:
        listener.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("KIKO_ERROR " + str(error), flush=True)
        raise SystemExit(1)
