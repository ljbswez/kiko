"""Device policy, failure recovery and context-safe bounded translation reuse."""

import json
import os
from pathlib import Path
import tempfile
import unittest
import urllib.error
from unittest.mock import Mock, patch

from backend import llama_runtime as llama
from backend.translation import LocalTranslator, TranslationRequest, SAKURA_ID
from scripts.benchmark_translation import select_result


class PerformancePolicyTests(unittest.TestCase):
    def setUp(self):
        self.environment = patch.dict(os.environ, {key: value for key, value in os.environ.items() if not key.startswith("KIKO_TRANSLATION_")}, clear=True)
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def test_auto_uses_cpu_without_a_valid_profile_and_env_overrides_are_bounded(self):
        with patch.object(llama, "load_profile", return_value={}):
            self.assertEqual(llama.runtime_options()["backend"], "cpu")
            with patch.dict(os.environ, KIKO_TRANSLATION_DEVICE="vulkan", KIKO_TRANSLATION_GPU_LAYERS="16", KIKO_TRANSLATION_THREADS="6"):
                options = llama.runtime_options()
                self.assertEqual((options["backend"], options["gpu_layers"], options["threads"]), ("vulkan", 16, 6))
            with patch.dict(os.environ, KIKO_TRANSLATION_THREADS="0"):
                with self.assertRaises(ValueError):
                    llama.runtime_options()

    def test_profile_is_machine_and_runtime_specific_and_malformed_values_are_ignored(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(llama, "profile_path", return_value=Path(directory) / "profile.json"):
            path = llama.profile_path()
            valid = {"runtime_version": llama.SPEC["version"], "machine_key": llama.machine_key(), "backend": "cpu", "threads": 6, "threads_batch": 8, "gpu_layers": 0}
            for fields in ({"machine_key": "other"}, {"runtime_version": "old"}, {"backend": "unknown"}, {"threads": 0}, {"threads": True}, {"backend": "vulkan", "gpu_layers": 0}):
                path.write_text(json.dumps({**valid, **fields}), encoding="utf-8")
                self.assertEqual(llama.load_profile(), {})
            path.write_text(json.dumps(valid), encoding="utf-8")
            self.assertEqual(llama.runtime_options()["threads"], 6)
            with patch.dict(os.environ, KIKO_TRANSLATION_DEVICE="vulkan"):
                self.assertFalse(llama.runtime_options()["tuned"])

    def test_vulkan_start_failure_recovers_on_cpu_and_reports_the_fallback(self):
        runtime = llama.LlamaRuntime()
        runtime._start = Mock(side_effect=[RuntimeError("driver failed"), None])
        with patch.object(llama, "runtime_options", return_value={"backend": "vulkan", "threads": 8, "threads_batch": 8, "gpu_layers": 99}), \
                patch.object(llama, "executable", return_value=Path(__file__)), patch.dict(os.environ, {}, clear=True):
            runtime.start(__file__)
        self.assertEqual(runtime._start.call_args.args[1]["backend"], "cpu")
        self.assertIn("driver failed", runtime.fallback_reason)
        runtime.stop()

    def test_vulkan_inference_failure_retries_on_cpu_but_input_errors_do_not(self):
        runtime = llama.LlamaRuntime(); runtime.options = {"backend": "vulkan", "gpu_layers": 99}; runtime.model = __file__
        runtime._start = Mock(); runtime._complete = Mock(side_effect=[urllib.error.URLError("device lost"), "译文"])
        with patch.object(llama, "executable", return_value=Path(__file__)), patch.dict(os.environ, {}, clear=True):
            self.assertEqual(runtime.complete([]), "译文")
            self.assertEqual(runtime._start.call_args.args[1]["backend"], "cpu")
            runtime._complete = Mock(side_effect=ValueError("input too long")); runtime._start.reset_mock()
            with self.assertRaises(ValueError):
                runtime.complete([])
            runtime._start.assert_not_called()
        runtime.stop()

    def test_benchmark_keeps_cpu_unless_the_measured_improvement_is_material(self):
        cpu = {"backend": "cpu", "threads": 8, "estimated_seconds": 10}
        gpu = {"backend": "vulkan", "threads": 8, "estimated_seconds": 9.5}
        self.assertEqual(select_result([cpu, gpu, {"error": "failed"}]), cpu)
        self.assertEqual(select_result([cpu, {**gpu, "estimated_seconds": 8}])["backend"], "vulkan")
        with self.assertRaises(RuntimeError):
            select_result([{"error": "failed"}])


class TranslationReuseTests(unittest.TestCase):
    def setUp(self):
        self.translator = LocalTranslator()
        self.translator._translate = Mock(side_effect=lambda request, cache: [
            {"id": row.id, "text": row.text, "translation": "有效译文", "warnings": []} for row in request.lines])
        self.addCleanup(self.translator.unload)

    def request(self, **options):
        return TranslationRequest(model=SAKURA_ID, lines=[{"id": "a", "text": "こんにちは。"}], **options)

    def test_equal_texts_reuse_results_with_new_ids_without_mutable_aliases(self):
        first = self.translator.translate(self.request(), "cache")
        first[0]["translation"] = "手改"; first[0]["warnings"].append("changed")
        request = self.request().model_copy(update={"lines": self.request().lines})
        request.lines[0].id = "b"
        second = self.translator.translate(request, "cache")
        self.assertTrue(self.translator.cache_hit)
        self.assertEqual(second[0]["id"], "b")
        self.assertEqual(second[0]["translation"], "有效译文")
        self.assertEqual(second[0]["warnings"], [])
        self.assertEqual(self.translator._translate.call_count, 1)

    def test_context_terms_language_model_and_cache_changes_prevent_reuse(self):
        base = self.request()
        self.translator.translate(base, "cache")
        variants = [self.request(before=[{"text": "前文"}]), self.request(after=[{"text": "后文"}]),
                    self.request(before=[{"text": "前文", "translation": "已有译文"}]),
                    self.request(glossary=[{"source": "猫", "target": "小猫"}]),
                    TranslationRequest(lines=[{"id": "a", "text": "こんにちは。"}]),
                    TranslationRequest(source="en", target="zh", lines=[{"id": "a", "text": "こんにちは。"}])]
        for request in variants:
            self.translator.translate(request, "cache")
            self.assertFalse(self.translator.cache_hit)
        self.translator.translate(base, "another-cache")
        self.assertFalse(self.translator.cache_hit)

    def test_cache_is_bounded_and_failures_are_not_cached(self):
        for index in range(70):
            self.translator.translate(TranslationRequest(lines=[{"id": "a", "text": str(index)}]), "cache")
        self.assertLessEqual(len(self.translator._results), 64)
        self.translator._translate.side_effect = ValueError("failed")
        for _ in range(2):
            with self.assertRaises(ValueError):
                self.translator.translate(self.request(), "cache")
        self.assertFalse(self.translator.cache_hit)


if __name__ == "__main__":
    unittest.main()
