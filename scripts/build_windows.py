"""Rebuild two standalone Python runtimes and the Windows portable distribution.

Requires Node 22.12+, Python, uv 0.10.9 and Windows .NET Framework csc. No venv is
copied and no model weights are included. Every build uses a new staging folder.
"""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import uuid
import zipfile

from desktop import SDK, compile_desktop

ROOT = Path(__file__).resolve().parent.parent
PYTHON_VERSION = "3.12.13"


def run(command, **kwargs):
    return subprocess.run([str(part) for part in command], check=True, cwd=ROOT, **kwargs)


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def copy_python(source, target):
    if (source / "pyvenv.cfg").exists() or not (source / "python312.dll").is_file():
        raise ValueError("Expected standalone CPython 3.12 Windows x64, not an existing venv")
    def ignore(directory, names):
        excluded = {name for name in names if name in ("__pycache__", "Scripts", "site-packages") or name.endswith(".pyc")}
        return excluded
    shutil.copytree(source, target, ignore=ignore)
    (target / "Lib" / "site-packages").mkdir(parents=True, exist_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python-distribution", type=Path, help="Pristine python-build-standalone directory; otherwise uv downloads it")
    parser.add_argument("--offline", action="store_true", help="Only use wheels in the workspace UV_CACHE_DIR")
    parser.add_argument("--wheel-cache", type=Path, help="Optional existing uv cache of locked wheels")
    parser.add_argument("--installed-frontend", action="store_true", help="Use already installed frontend build tools")
    args = parser.parse_args()
    if os.name != "nt":
        raise SystemExit("Build on Windows x64.")
    uv = shutil.which("uv")
    if not uv:
        raise SystemExit("Install uv 0.10.9 first.")
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    output = ROOT / "release"
    output.mkdir(exist_ok=True)
    work = ROOT / ".cache" / ("windows-build-" + uuid.uuid4().hex[:10])
    stage = work / "stage"
    stage.mkdir(parents=True)
    env = {key: value for key, value in os.environ.items() if key.upper() not in ("PYTHONHOME", "PYTHONPATH", "VITE_KIKO_API_URL")}
    env.update(UV_CACHE_DIR=str((args.wheel_cache or ROOT / ".cache" / "uv").resolve()), UV_PYTHON_INSTALL_DIR=str(ROOT / ".cache" / "build-python"),
               UV_LINK_MODE="copy", PYTHONUTF8="1", PYTHONNOUSERSITE="1")
    uv_flags = ["--offline"] if args.offline else []
    source_python = args.python_distribution
    if source_python is None:
        run([uv, "python", "install", PYTHON_VERSION, *uv_flags], env=env)
        result = run([uv, "python", "find", "--managed-python", "--no-python-downloads", PYTHON_VERSION], env=env, capture_output=True, text=True)
        source_python = Path(result.stdout.strip()).parent
    source_python = source_python.resolve()
    run([source_python / "python.exe", "-c", "import struct,sys; assert sys.version_info[:3] == (3,12,13) and struct.calcsize('P') == 8"], env=env)
    for name, requirements in (("base", "requirements.lock"), ("asr", "requirements-asr.lock")):
        runtime = stage / "runtime" / name
        copy_python(source_python, runtime)
        command = [uv, "pip", "install", "--python", runtime / "python.exe", "--target", runtime / "Lib" / "site-packages",
                   "--only-binary", ":all:", "--no-deps", "-r", ROOT / "backend" / requirements, *uv_flags]
        if name == "asr":
            command += ["--extra-index-url", "https://download.pytorch.org/whl/cpu", "--index-strategy", "unsafe-best-match"]
        run(command, env=env)
        run([uv, "pip", "check", "--python", runtime / "python.exe"], env=env)
    if not args.installed_frontend:
        run(["npm.cmd", "ci"], env=env)
    run(["npm.cmd", "run", "build"], env=env)
    shutil.copytree(ROOT / "dist", stage / "dist")
    (stage / "backend").mkdir()
    for path in (ROOT / "backend").glob("*.py"):
        if not path.name.startswith("test_"):
            shutil.copyfile(path, stage / "backend" / path.name)
    shutil.copyfile(ROOT / "backend" / "longform-recommendation.json", stage / "backend" / "longform-recommendation.json")
    (stage / "packaging").mkdir()
    shutil.copyfile(ROOT / "packaging" / "translation-runtime.json", stage / "packaging" / "translation-runtime.json")
    for name in ("package.json", "LICENSE", "README.md", "THIRD_PARTY_NOTICES.md"):
        shutil.copyfile(ROOT / name, stage / name)
    shutil.copytree(ROOT / "docs", stage / "docs")
    for path in (ROOT / "backend").glob("*.lock"):
        shutil.copyfile(path, stage / path.name)
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe"
    compile_desktop(stage, compiler, args.offline)
    # Relocate before probing. Chinese and spaces are deliberate acceptance cases.
    relocated = work / "搬移 验证" / "Kiko"
    if not work.resolve().is_relative_to((ROOT / ".cache").resolve()) or not all(
            path.resolve().is_relative_to(work.resolve()) for path in (stage, relocated)):
        raise ValueError("Refusing to move staging outside the workspace build directory")
    relocated.parent.mkdir()
    stage.rename(relocated)
    base = relocated / "runtime" / "base" / "python.exe"
    asr = relocated / "runtime" / "asr" / "python.exe"
    run([base, "-c", "import faster_whisper, uvicorn, av, sentencepiece, ctranslate2; print('Base native imports OK')"], env=env)
    probe = subprocess.run(
        [str(asr), "-m", "backend.asr_worker", "--probe"], cwd=relocated, env=env, check=True, capture_output=True, text=True, encoding="utf-8")
    marker = json.loads(probe.stdout)
    marker["python"] = "python.exe"
    (relocated / "runtime" / "asr" / "runtime.json").write_text(json.dumps(marker, indent=2) + "\n", encoding="utf-8")
    notices = relocated / "licenses"
    for label, interpreter in (("base", base), ("asr", asr)):
        run([interpreter, ROOT / "scripts" / "collect_notices.py", notices, "--label", label], env=env)
        shutil.copyfile(relocated / "runtime" / label / "LICENSE.txt", notices / f"python-{label}-LICENSE.txt")
    run([sys.executable, ROOT / "scripts" / "smoke_portable.py", relocated, "--data", work / "smoke-data"], env=env)
    # Avoid distributing generated bytecode with build-machine paths embedded.
    for path in relocated.rglob("*.pyc"):
        path.unlink()
    # SciPy ships audio fixtures unrelated to Kiko. Keep libraries and their licenses.
    for path in (relocated / "runtime").glob("*/Lib/site-packages/scipy/io/tests/data/*.wav"):
        path.unlink()
    inventory = {"app": "Kiko", "version": version, "python": PYTHON_VERSION, "architecture": "windows-x64",
                 "built_at": datetime.now(timezone.utc).isoformat(), "engines": ["faster-whisper", "qwen3-asr", "sherpa-onnx"],
                 "weights_included": False, "desktop": "WebView2", "webview2_sdk": SDK, "clean_windows_manual_acceptance": "pending",
                 "locks": {path.name: sha256(path) for path in (ROOT / "backend").glob("*.lock")}}
    (relocated / "build-manifest.json").write_text(json.dumps(inventory, indent=2) + "\n", encoding="utf-8")
    package_windows(relocated, output, version, env)


def package_windows(relocated, output, version, env):
    archive = output / f"Kiko-{version}-windows-x64.zip"
    # uv console entry points embed the build interpreter path. Kiko invokes
    # modules through python.exe and needs the native libraries in Scripts/.
    wrappers = {relocated / "runtime" / name / "Lib/site-packages/bin" for name in ("base", "asr")}
    home = Path.home()
    forbidden = [value.encode(encoding) for value in (str(home), home.as_posix(), str(ROOT), ROOT.as_posix())
                 for encoding in ("utf-8", "utf-16le")]
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as target:
        for path in sorted(relocated.rglob("*")):
            if path.is_file() and not wrappers.intersection(path.parents):
                target.write(path, "Kiko/" + path.relative_to(relocated).as_posix())
    with zipfile.ZipFile(archive) as payload:
        for name in payload.namelist():
            content = payload.read(name)
            if any(prefix in content for prefix in forbidden):
                raise ValueError(f"Build machine path embedded in {name}")
    (output / (archive.name + ".sha256")).write_text(f"{sha256(archive)}  {archive.name}\n", encoding="utf-8")
    shutil.copyfile(relocated / "build-manifest.json", output / "windows-build-manifest.json")
    run([sys.executable, ROOT / "scripts" / "installer.py", archive], env=env)
    print(f"Built {archive.name}. Manual release acceptance is still required; see docs/RELEASING.md.")


if __name__ == "__main__":
    main()
