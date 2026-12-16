"""Distribution contracts using synthetic weights, never downloading models."""

import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import config, runtime, server
from backend.model_store import ModelStore, dependencies, requirements, snapshot_directory, weights_ready
from backend.models import MODEL_SPECS
from backend.portable import bind_socket, configure_environment, existing_instance


def populate(cache, spec):
    repository = Path(cache) / ("models--" + spec["repository"].replace("/", "--"))
    revision = spec.get("revision", "a" * 40)
    if "revision" not in spec:
        (repository / "refs").mkdir(parents=True, exist_ok=True)
        (repository / "refs" / "main").write_text(revision)
    directory = repository / "snapshots" / revision
    directory.mkdir(parents=True, exist_ok=True)
    for alternatives in requirements(spec):
        (directory / alternatives[0]).write_bytes(b"synthetic fixture, not model weights")
    return directory


def wait_finished(store, model="small"):
    deadline = time.monotonic() + 2
    while store.status(model)["state"] == "downloading":
        if time.monotonic() > deadline:
            raise AssertionError("Download test thread did not finish")
        time.sleep(0.005)


class HardwareTests(unittest.TestCase):
    def test_reports_hardware_and_configured_device(self):
        with patch.dict(os.environ, {"KIKO_CUDA": "1"}), patch.object(server.psutil, "cpu_count", return_value=12):
            info = server.hardware_info()
        self.assertEqual(info["threads"], 12)
        self.assertGreater(info["memory_gb"], 0)
        self.assertIsInstance(info["gpu"], list)
        self.assertEqual(info["whisper_device"], "CUDA")

    def test_missing_disk_metrics_do_not_hide_models(self):
        with patch.object(server.shutil, "disk_usage", side_effect=OSError), patch.object(server.psutil, "cpu_count", return_value=None):
            info = server.model_status()
        self.assertIsNone(info["hardware"]["disk_free_gb"])
        self.assertEqual(info["hardware"]["threads"], 1)
        self.assertEqual(len(info["models"]), len(MODEL_SPECS))


class ModelCacheTests(unittest.TestCase):
    def test_missing_empty_and_partial_snapshots_are_never_ready(self):
        with tempfile.TemporaryDirectory() as cache:
            spec = MODEL_SPECS["small"]
            self.assertFalse(weights_ready(spec, cache))
            directory = populate(cache, spec)
            self.assertTrue(weights_ready(spec, cache))
            (directory / "model.bin").write_bytes(b"")
            self.assertFalse(weights_ready(spec, cache))
            (directory / "model.bin").unlink()
            (directory / "model.bin.incomplete").write_bytes(b"partial")
            self.assertFalse(weights_ready(spec, cache))

    def test_qwen_needs_both_recognition_and_alignment_snapshots(self):
        with tempfile.TemporaryDirectory() as cache:
            store = ModelStore(cache)
            specs = dependencies("qwen3-asr-1.7b")
            populate(cache, specs[0])
            self.assertFalse(store.status("qwen3-asr-1.7b")["weights_ready"])
            populate(cache, specs[1])
            self.assertTrue(store.status("qwen3-asr-1.7b")["weights_ready"])

    def test_cache_ref_cannot_escape_snapshots(self):
        with tempfile.TemporaryDirectory() as cache:
            spec = MODEL_SPECS["small"]
            populate(cache, spec)
            ref = Path(cache) / "models--Systran--faster-whisper-small" / "refs" / "main"
            ref.write_text("../../outside")
            self.assertIsNone(snapshot_directory(spec, cache))

    def test_already_cached_model_prepare_does_not_need_network(self):
        with tempfile.TemporaryDirectory() as cache:
            populate(cache, MODEL_SPECS["small"])
            def offline_download(*args):
                self.fail("Cached preparation must stay offline")
            store = ModelStore(cache, offline_download)
            store.prepare("small")
            self.assertEqual(store.status("small")["state"], "ready")
            self.assertIsNone(store.active)

    def test_prepare_deduplicates_and_health_work_is_not_blocked(self):
        with tempfile.TemporaryDirectory() as cache:
            entered, release = threading.Event(), threading.Event()
            calls = []

            def download(model, directory):
                calls.append(model)
                entered.set()
                release.wait(timeout=2)
                populate(directory, MODEL_SPECS[model])

            store = ModelStore(cache, download)
            store.prepare("small")
            self.assertTrue(entered.wait(timeout=1))
            try:
                store.prepare("small")
                self.assertEqual(store.status("small")["state"], "downloading")
                with self.assertRaises(RuntimeError):
                    store.prepare("medium")
                client = TestClient(server.app)
                with patch.object(server, "MODEL_STORE", store):
                    self.assertEqual(client.get("/health").status_code, 200)
                    self.assertEqual(client.get("/models").json()["models"][0]["state"], "downloading")
            finally:
                release.set()
            wait_finished(store)
            self.assertEqual(calls, ["small"])
            self.assertEqual(store.status("small")["state"], "ready")

    def test_failed_download_can_retry_and_deleted_cache_is_detected(self):
        with tempfile.TemporaryDirectory() as cache:
            attempts = []

            def download(model, directory):
                attempts.append(model)
                if len(attempts) == 1:
                    raise OSError("synthetic network failure")
                populate(directory, MODEL_SPECS[model])

            store = ModelStore(cache, download)
            with self.assertLogs("backend.model_store", level="ERROR"):
                store.prepare("small")
                wait_finished(store)
            self.assertEqual(store.status("small")["state"], "error")
            store.prepare("small")
            wait_finished(store)
            self.assertTrue(store.status("small")["weights_ready"])
            (snapshot_directory(MODEL_SPECS["small"], cache) / "model.bin").unlink()
            self.assertEqual(store.status("small")["state"], "missing")


class DistributionTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(server.app)

    def test_version_and_distribution_discovery(self):
        self.assertEqual(self.client.get("/__kiko").json()["version"], config.VERSION)
        with patch.dict(os.environ, {"KIKO_DISTRIBUTION": "portable"}):
            self.assertEqual(self.client.get("/health").json()["distribution"], "portable")

    def test_foreign_origin_cannot_trigger_download_or_transcription(self):
        with patch.object(server.MODEL_STORE, "prepare") as prepare, patch.object(server, "recognize") as recognize:
            self.assertEqual(self.client.post("/models/small/prepare", headers={"Origin": "https://example.invalid"}).status_code, 403)
            self.assertEqual(self.client.post("/transcribe", headers={"Origin": "null"}, files={"audio": ("x.wav", b"x")}).status_code, 403)
            prepare.assert_not_called()
            recognize.assert_not_called()

    def test_configured_development_and_same_origin_are_allowed(self):
        with patch.dict(os.environ, {"KIKO_DEV_ORIGINS": "http://127.0.0.1:5174"}):
            response = self.client.get("/health", headers={"Origin": "http://127.0.0.1:5174"})
            self.assertEqual(response.headers["access-control-allow-origin"], "http://127.0.0.1:5174")
            self.assertEqual(self.client.get("/health", headers={"Origin": "http://127.0.0.1:5173"}).status_code, 403)
            self.assertEqual(self.client.get("/health", headers={"Origin": "http://testserver"}).status_code, 200)

    def test_prepare_validates_ids_runtime_and_busy_state(self):
        self.assertEqual(self.client.post("/models/unknown/prepare").status_code, 400)
        with patch.object(server, "runtime_status", return_value={"available": False, "error": "missing"}):
            self.assertEqual(self.client.post("/models/qwen3-asr-1.7b/prepare").status_code, 503)
        with patch.object(server.MODEL_STORE, "prepare", side_effect=RuntimeError("busy")):
            self.assertEqual(self.client.post("/models/small/prepare").status_code, 409)

    def test_static_service_does_not_expose_source_or_cache(self):
        for route in ("/backend/server.py", "/package.json", "/.cache/asr-runtime.json", "/assets/../../backend/server.py"):
            self.assertEqual(self.client.get(route).status_code, 404)

    def test_relative_runtime_marker_survives_move_and_malformed_marker_is_safe(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "中文 folder"
            root.mkdir()
            executable = root / "python.exe"
            executable.write_bytes(b"synthetic executable")
            marker = root / "runtime.json"
            marker.write_text(json.dumps({"ok": True, "python": "python.exe", "versions": {}}))
            # Exercise real path resolution even when Windows supplies a short TEMP path.
            alias = root / "nested"
            alias.mkdir()
            with patch.object(runtime, "MARKER", marker), patch.dict(os.environ, {"KIKO_ASR_PYTHON": str(alias / ".." / executable.name)}):
                status = runtime.runtime_status()
                self.assertTrue(status["available"])
                self.assertEqual(Path(status["python"]), executable.resolve())
                marker.write_text("[]")
                self.assertFalse(runtime.runtime_status()["available"])

    def test_fixed_port_reports_conflict_without_choosing_another(self):
        listener = bind_socket(0)
        try:
            with self.assertRaisesRegex(RuntimeError, str(listener.getsockname()[1])):
                bind_socket(listener.getsockname()[1])
        finally:
            listener.close()

    def test_existing_instance_requires_same_version_and_portable_distribution(self):
        class Response(io.BytesIO):
            pass
        for change, expected in (({}, True), ({"version": "old"}, False), ({"app": "other"}, False), ({"distribution": "source"}, False)):
            info = {"app": "kiko", "version": config.VERSION, "distribution": "portable", **change}
            with patch("urllib.request.OpenerDirector.open", return_value=Response(json.dumps(info).encode())):
                self.assertEqual(existing_instance(), expected)

    def test_portable_paths_are_relative_to_program_and_user_data(self):
        with patch.dict(os.environ, {"KIKO_DATA_DIR": str(Path(tempfile.gettempdir()) / "kiko-test-data")}, clear=True):
            configure_environment()
            self.assertEqual(config.distribution(), "portable")
            self.assertEqual(os.environ["KIKO_ASR_PYTHON"], str(config.ROOT / "runtime" / "asr" / "python.exe"))
            self.assertEqual(Path(os.environ["KIKO_MODEL_DIR"]).parent, config.data_dir())
            self.assertEqual(config.development_origins(), [])


if __name__ == "__main__":
    unittest.main()
