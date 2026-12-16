"""Compile a per-user installer with a verified embedded portable payload."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build(archive):
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    with zipfile.ZipFile(archive) as payload:
        if json.loads(payload.read("Kiko/build-manifest.json"))["version"] != version:
            raise ValueError("Installer and portable version mismatch")
    target = archive.parent / f"Kiko-{version}-Setup-x64.exe"
    compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    with tempfile.TemporaryDirectory(dir=ROOT / ".cache") as build_dir:
        source = Path(build_dir) / "Setup.cs"
        template = (ROOT / "packaging/Setup.cs").read_text(encoding="utf-8-sig")
        source.write_text(template.replace("@VERSION@", version).replace("@SHA256@", digest(archive))
                          .replace("@SIZE@", str(archive.stat().st_size)), encoding="utf-8-sig")
        stub = Path(build_dir) / target.name
        subprocess.run([str(compiler), "/nologo", "/target:winexe", "/platform:x64", "/optimize+",
                        "/reference:System.IO.Compression.dll", "/reference:System.Drawing.dll",
                        "/reference:System.Windows.Forms.dll", "/out:" + str(stub), str(source)], check=True)
        with stub.open("ab") as output, archive.open("rb") as stream:
            shutil.copyfileobj(stream, output, 1024 * 1024)
        stub.replace(target)
    target.with_suffix(".exe.sha256").write_text(f"{digest(target)}  {target.name}\n", encoding="utf-8")
    print("Built", target.name)


if __name__ == "__main__":
    build(Path(sys.argv[1]).resolve())
