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


def test_models(models, audio):
    """Use only an explicit recording and an existing offline model cache."""
    import uuid
    boundary = uuid.uuid4().hex
    media = audio.read_bytes()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    failed = []
    for model in models:
        for profile in [model["profiles"][0]] + (["longform_verified"] if "longform_verified" in model["profiles"] else []):
            fields = {"model_size": model["id"], "profile": profile}
            parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
                     for key, value in fields.items()]
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="audio"; filename="clip{audio.suffix}"\r\n'
                         'Content-Type: application/octet-stream\r\n\r\n')
            body = "".join(parts).encode() + media + f"\r\n--{boundary}--\r\n".encode()
            request = urllib.request.Request(URL + "/transcribe", data=body,
                                             headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
            start = time.monotonic()
            try:
                with opener.open(request, timeout=600) as response:
                    result = json.load(response)
                rows = result["segments"]
                assert any(row["text"].strip() for row in rows), "empty transcript"
                assert all(0 <= row["startMs"] <= row["endMs"] <= result["duration"] * 1000 + 1000 for row in rows)
                print("PASS", model["id"], profile, len(rows), "segments", round(time.monotonic() - start, 2), "s",
                      result.get("timestamp_type"), flush=True)
            except Exception as error:
                failed.append(model["id"])
                print("FAIL", model["id"], profile, error.read().decode()[:500] if isinstance(error, urllib.error.HTTPError)
                      else repr(error), flush=True)
    if failed:
        raise RuntimeError("Recognition failed for " + ", ".join(failed))


def smoke(folder, data, audio=None, models=None):
    # Do not borrow a running installation and mistake it for this build.
    import socket
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 18787))
    env = {key: value for key, value in os.environ.items() if key.upper() not in (
        "PYTHONHOME", "PYTHONPATH", "KIKO_ASR_PYTHON", "KIKO_ASR_MARKER", "KIKO_MODEL_DIR", "VITE_KIKO_API_URL")}
    env.update(KIKO_DATA_DIR=str(data.resolve()), HF_HUB_OFFLINE="1", PYTHONUTF8="1")
    if models:
        env["KIKO_MODEL_DIR"] = str(models.resolve())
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
            print("PASS: relocated HTTP assets, all-engine availability, same-version reuse, origin protection.")
            if audio:
                test_models(health["models"], audio)
        finally:
            child.terminate()
            try:
                child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def smoke_desktop(folder, data):
    import socket
    env = os.environ.copy()
    env.update(KIKO_DATA_DIR=str(data.resolve()), HF_HUB_OFFLINE="1")
    log = data / "logs" / "launcher.log"
    previous = log.stat().st_size if log.exists() else 0
    subprocess.run([str(folder / "Kiko.exe"), "--smoke"], cwd=folder, env=env, check=True, timeout=90)
    events = log.read_bytes()[previous:]
    assert b"KIKO_DESKTOP_READY" in events and b"KIKO_DESKTOP_SAVED" in events, "Missing desktop startup or save event"
    for _ in range(50):
        with socket.socket() as probe:
            probe.settimeout(0.2)
            if probe.connect_ex(("127.0.0.1", 18787)) != 0:
                print("PASS: desktop WebView2 loaded the editor, acknowledged save and released port 18787.")
                return
        time.sleep(0.1)
    raise RuntimeError("Desktop service did not exit")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--desktop", action="store_true")
    parser.add_argument("--audio", type=Path, help="Short permitted Japanese speech for a full offline recognition test")
    parser.add_argument("--models", type=Path, help="Offline model cache")
    args = parser.parse_args()
    if bool(args.audio) != bool(args.models):
        parser.error("Supply both --audio and --models for recognition tests")
    smoke(args.folder.resolve(), args.data.resolve(), args.audio, args.models)
    if args.desktop:
        smoke_desktop(args.folder.resolve(), args.data.resolve())
