"""Check a relocated portable folder via HTTP, without installing system tools."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.error
import urllib.request

URL = "http://127.0.0.1:18787"


def get(route):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(URL + route, timeout=2) as response:
        return response.status, response.read(), response.headers


def smoke(folder, data):
    # Do not borrow a running installation and mistake it for this build.
    import socket
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 18787))
    env = {key: value for key, value in os.environ.items() if key.upper() not in (
        "PYTHONHOME", "PYTHONPATH", "KIKO_ASR_PYTHON", "KIKO_ASR_MARKER", "KIKO_MODEL_DIR", "VITE_KIKO_API_URL")}
    env.update(KIKO_DATA_DIR=str(data.resolve()), HF_HUB_OFFLINE="1", PYTHONUTF8="1")
    data.mkdir(parents=True, exist_ok=True)
    with (data / "smoke.log").open("w", encoding="utf-8") as log:
        child = subprocess.Popen([str(folder / "runtime" / "base" / "python.exe"), "-u", "-m", "backend.portable"],
                                 cwd=folder, env=env, stdout=log, stderr=log,
                                 creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        try:
            deadline = time.monotonic() + 60
            while True:
                if child.poll() is not None:
                    raise RuntimeError("Portable service exited; inspect smoke.log")
                try:
                    info = json.loads(get("/__kiko")[1])
                    if info.get("distribution") == "portable":
                        break
                except (OSError, ValueError, urllib.error.URLError):
                    pass
                if time.monotonic() >= deadline:
                    raise RuntimeError("Portable service startup timed out")
                time.sleep(0.25)
            health = json.loads(get("/health")[1])
            assert health["ok"] and len(health["model_ids"]) == 7, health
            assert health["optional_runtime"]["available"], health
            assert b'<div id="app"' in get("/")[1]
            assert len(json.loads(get("/models")[1])["models"]) == 7
            # Same version reuses this process and exits instead of changing port.
            duplicate = subprocess.run([str(folder / "runtime" / "base" / "python.exe"), "-m", "backend.portable"],
                                       cwd=folder, env=env, capture_output=True, text=True, encoding="utf-8", timeout=20)
            assert duplicate.returncode == 0 and "KIKO_REUSED" in duplicate.stdout, duplicate.stderr
            request = urllib.request.Request(URL + "/models/small/prepare", method="POST", headers={"Origin": "https://example.invalid"})
            try:
                urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request)
                raise AssertionError("Foreign website was allowed to start a download")
            except urllib.error.HTTPError as error:
                assert error.code == 403
            print("PASS: relocated HTTP assets, all-engine availability, same-version reuse, origin protection. No ASR weights tested.")
        finally:
            child.terminate()
            try:
                child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--data", type=Path, required=True)
    args = parser.parse_args()
    smoke(args.folder.resolve(), args.data.resolve())
