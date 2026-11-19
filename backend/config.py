"""Shared paths for source installs and relocatable Windows distributions."""

import json
import hashlib
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]


def workspace_id():
    location = ROOT.resolve().as_posix()
    if os.name == "nt":
        location = location.lower()
    return hashlib.sha256(location.encode("utf-8")).hexdigest()


def distribution():
    return os.environ.get("KIKO_DISTRIBUTION", "source")


def data_dir():
    configured = os.environ.get("KIKO_DATA_DIR")
    if configured:
        return Path(configured).expanduser().resolve()
    local = os.environ.get("LOCALAPPDATA")
    return ((Path(local) if local else Path.home() / ".local" / "share") / "Kiko").resolve()


def model_dir():
    return Path(os.environ.get("KIKO_MODEL_DIR", data_dir() / "models")).expanduser().resolve()


def log_dir():
    directory = data_dir() / "logs"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def development_origins():
    configured = os.environ.get("KIKO_DEV_ORIGINS")
    if configured is not None:
        return [origin.strip().rstrip("/") for origin in configured.split(",") if origin.strip()]
    return [f"http://{host}:{port}" for host in ("127.0.0.1", "localhost") for port in range(5173, 5183)]
