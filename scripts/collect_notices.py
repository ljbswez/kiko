"""Collect package metadata and bundled license/notice files in this interpreter.

Run once per clean portable environment. Output paths are relative, never local
interpreter paths. Bundled native-library notices are retained alongside Python
metadata; release reviewers must inspect THIRD_PARTY_NOTICES.md as well.
"""

import argparse
import importlib.metadata as metadata
import json
from pathlib import Path
import shutil
import sys


def collect(output, label):
    output = Path(output)
    prefix = Path(sys.prefix)
    inventory = []
    for distribution in sorted(metadata.distributions(), key=lambda item: item.metadata["Name"].lower()):
        name, version = distribution.metadata["Name"], distribution.version
        target = output / label / f"{name}-{version}"
        notices = []
        for file in distribution.files or []:
            if any(part == ".." for part in file.parts):
                continue
            if not any(word in file.name.lower() for word in ("license", "licence", "copying", "notice", "copyright")):
                continue
            source = Path(distribution.locate_file(file))
            if source.is_file() and source.resolve().is_relative_to(prefix.resolve()):
                destination = target / str(file).replace("\\", "/")
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, destination)
                notices.append(destination.relative_to(output).as_posix())
        info = {"name": name, "version": version,
                "license": distribution.metadata.get("License-Expression") or distribution.metadata.get("License") or "UNKNOWN",
                "project_urls": distribution.metadata.get_all("Project-URL") or [], "notices": notices}
        target.mkdir(parents=True, exist_ok=True)
        # Include full metadata: upstream credits/attribution sometimes live here.
        (target / "METADATA.txt").write_text(distribution.read_text("METADATA") or "", encoding="utf-8")
        inventory.append(info)
    output.mkdir(parents=True, exist_ok=True)
    (output / f"{label}-packages.json").write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return inventory


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--label", required=True)
    args = parser.parse_args()
    collect(args.output, args.label)
