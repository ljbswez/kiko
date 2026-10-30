"""Capture installed dependency closure for the supported Python 3.12 target.

Run with the interpreter whose packages have been validated. Does not install.
"""

import argparse
import importlib.metadata as metadata
from pathlib import Path

from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def capture(requirements):
    environment = {**default_environment(), "python_version": "3.12", "python_full_version": "3.12.13"}
    installed = {canonicalize_name(d.metadata["Name"]): d for d in metadata.distributions()}
    pending = [Requirement(line) for line in requirements.splitlines() if line.strip() and not line.startswith("#")]
    found = {}
    visited = set()
    while pending:
        requirement = pending.pop()
        name = canonicalize_name(requirement.name)
        extras = tuple(sorted(requirement.extras))
        if (name, extras) in visited:
            continue
        visited.add((name, extras))
        distribution = installed[name]
        if requirement.specifier and distribution.version not in requirement.specifier:
            raise ValueError(f"{name}=={distribution.version} does not satisfy {requirement}")
        found[name] = distribution.version
        for raw in distribution.requires or []:
            child = Requirement(raw)
            if not child.marker or any(child.marker.evaluate({**environment, "extra": extra}) for extra in ("", *extras)):
                pending.append(child)
    return "# Captured installed closure; target CPython 3.12.13. Refresh only after validation.\n" + "\n".join(
        f"{name}=={version}" for name, version in sorted(found.items())) + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("requirements", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.write_text(capture(args.requirements.read_text(encoding="utf-8")), encoding="utf-8")
