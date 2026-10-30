"""Install locked project environments; never modify the caller's Python."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--all-engines", action="store_true")
    args = parser.parse_args()
    uv = shutil.which("uv")
    if not uv:
        raise SystemExit("Install uv first: https://docs.astral.sh/uv/getting-started/installation/")
    environment = ROOT / ".venv"
    executable = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    env = {**os.environ, "UV_CACHE_DIR": str(ROOT / ".cache" / "uv"), "PYTHONUTF8": "1"}
    if not executable.is_file():
        subprocess.run([uv, "venv", "--python", "3.12", str(environment)], env=env, check=True)
    subprocess.run([uv, "pip", "sync", "--python", str(executable), str(ROOT / "backend" / "requirements.lock")], env=env, check=True)
    if args.all_engines:
        subprocess.run([str(executable), str(ROOT / "backend" / "setup_asr.py")], cwd=ROOT, env=env, check=True)
    print("Ready. Run npm ci, then npm start. No model weights were downloaded.")


if __name__ == "__main__":
    main()
