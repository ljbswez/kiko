"""Build a source ZIP using a reviewed allowlist, never by zipping the workspace."""

import hashlib
import json
from pathlib import Path
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent


def source_files(root=ROOT):
    spec = json.loads((root / "packaging" / "source-files.json").read_text(encoding="utf-8"))
    paths = {root / name for name in spec["files"]}
    for pattern in spec["patterns"]:
        paths.update(root.glob(pattern))
    for path in paths:
        if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
            raise ValueError(f"Missing or unsafe release path: {path.name}")
    return sorted(paths, key=lambda path: path.relative_to(root).as_posix())


def checksum(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def main():
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    output = ROOT / "release"
    output.mkdir(exist_ok=True)
    archive = output / f"Kiko-{version}-source.zip"
    files = source_files()
    prefix = f"Kiko-{version}"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as destination:
        for path in files:
            info = zipfile.ZipInfo(f"{prefix}/{path.relative_to(ROOT).as_posix()}", date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            destination.writestr(info, path.read_bytes())
    (output / (archive.name + ".sha256")).write_text(f"{checksum(archive)}  {archive.name}\n", encoding="utf-8")
    (output / "source-manifest.json").write_text(json.dumps({"version": version, "files": [
        {"path": path.relative_to(ROOT).as_posix(), "sha256": checksum(path)} for path in files]}, indent=2) + "\n", encoding="utf-8")
    print(f"Created {archive.name}: {len(files)} reviewed source files.")


if __name__ == "__main__":
    main()
