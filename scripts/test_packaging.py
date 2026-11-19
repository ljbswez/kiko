"""Release allowlist and portable layout checks using synthetic trees."""

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

from build_windows import copy_python
from package_source import ROOT, source_files


class PackagingTests(unittest.TestCase):
    def test_source_allowlist_excludes_private_and_third_party_data(self):
        paths = [path.relative_to(ROOT).as_posix() for path in source_files()]
        self.assertIn("LICENSE", paths)
        self.assertIn("backend/requirements.lock", paths)
        self.assertIn(".github/workflows/windows.yml", paths)
        self.assertIn("启动 Kiko.cmd", paths)
        self.assertIn("scripts/start.mjs", paths)
        self.assertIn("packaging/translation-runtime.json", paths)
        self.assertIn("backend/llama_runtime.py", paths)
        self.assertIn("samples/speech-evaluation/evaluate.py", paths)
        for path in paths:
            self.assertFalse(any(part in (".cache", "node_modules", "dist", "release", "audio", "sources", "runs", "__pycache__") for part in Path(path).parts), path)
            self.assertNotIn(Path(path).suffix, (".wav", ".mp3", ".pdf", ".zip", ".safetensors", ".onnx", ".bin"))
            if path.startswith("samples/"):
                self.assertTrue(path.endswith(".py"), path)
        self.assertNotIn("samples/speech-evaluation/manifest.json", paths)
        self.assertNotIn("samples/long-speech-evaluation/verification.html", paths)

    def test_whitelist_does_not_pick_up_unexpected_root_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "packaging").mkdir()
            (root / "packaging" / "source-files.json").write_text(json.dumps({"files": ["LICENSE"], "patterns": []}))
            (root / "LICENSE").write_text("synthetic")
            (root / "private-audio.wav").write_bytes(b"private")
            (root / ".env").write_text("TOKEN=synthetic")
            self.assertEqual([path.name for path in source_files(root)], ["LICENSE"])

    def test_standalone_copy_does_not_import_existing_packages_or_script_wrappers(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "standalone"
            (source / "Lib" / "site-packages").mkdir(parents=True)
            (source / "Scripts").mkdir()
            (source / "Scripts" / "pip.exe").write_bytes(b"absolute-path wrapper")
            (source / "Lib" / "site-packages" / "private.py").write_text("private")
            (source / "python312.dll").write_bytes(b"runtime fixture")
            (source / "Lib" / "os.py").write_text("stdlib fixture")
            target = root / "relocated 中文"
            copy_python(source, target)
            self.assertTrue((target / "Lib" / "os.py").is_file())
            self.assertFalse((target / "Lib" / "site-packages" / "private.py").exists())
            self.assertFalse((target / "Scripts").exists())
            (source / "pyvenv.cfg").write_text("home = personal-path")
            with self.assertRaises(ValueError):
                copy_python(source, root / "invalid")

    def test_package_and_lockfile_versions_agree(self):
        package = json.loads((ROOT / "package.json").read_text())
        lock = json.loads((ROOT / "package-lock.json").read_text())
        self.assertEqual(package["version"], lock["version"])
        self.assertEqual(package["version"], lock["packages"][""]["version"])


if __name__ == "__main__":
    unittest.main()
