"""Translation contracts without downloading weights or translating test fixtures remotely."""

import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from backend import server
from backend.model_store import ModelStore
from backend.translation import TRANSLATION_SPECS, LocalTranslator, TranslationRequest
from backend.test_distribution import populate


class TranslationTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(server.app)

    def test_invalid_directions_duplicate_ids_and_oversized_requests_are_rejected(self):
        for options in ({"source": "xx"}, {"source": "ja", "target": "ja"}, {"model": "unknown"},
                        {"lines": [{"id": "a", "text": "x"}] * 2},
                        {"lines": [{"id": str(i), "text": "x"} for i in range(17)]},
                        {"lines": [{"id": "a", "text": "x" * 4001}]}):
            payload = {"lines": [{"id": "a", "text": "日本語"}], **options}
            self.assertEqual(self.client.post("/translate", json=payload).status_code, 422)

    def test_partial_translation_snapshot_is_not_ready(self):
        with tempfile.TemporaryDirectory() as cache:
            store = ModelStore(cache, registry=TRANSLATION_SPECS)
            spec = TRANSLATION_SPECS["m2m100-418m-int8"]
            directory = populate(cache, spec)
            self.assertTrue(store.status("m2m100-418m-int8")["weights_ready"])
            (directory / "sentencepiece.bpe.model").unlink()
            self.assertFalse(store.status("m2m100-418m-int8")["weights_ready"])

    def test_missing_weights_do_not_trigger_an_implicit_download(self):
        with tempfile.TemporaryDirectory() as cache:
            store = ModelStore(cache, downloader=Mock(side_effect=AssertionError("No implicit download")), registry=TRANSLATION_SPECS)
            with patch.object(server, "TRANSLATION_STORE", store), patch.object(server, "translation_available", return_value=True):
                response = self.client.post("/translate", json={"lines": [{"id": "a", "text": "原文"}]})
                self.assertEqual(response.status_code, 409)
                store.downloader.assert_not_called()

    def test_health_and_model_management_include_translation(self):
        self.assertIn("translation", self.client.get("/health").json())
        data = self.client.get("/translation/models").json()
        self.assertIn("m2m100-418m-int8", [model["id"] for model in data["models"]])
        self.assertEqual(data["default_model"], "sakura-galtransl-7b-v3.7")
        self.assertIn("zh", data["languages"])
        self.assertEqual(self.client.post("/translation/models/unknown/prepare").status_code, 400)

    def test_translation_uses_inference_lock_and_releases_it_after_failures(self):
        store = Mock(); store.status.return_value = {"weights_ready": True}
        payload = {"lines": [{"id": "a", "text": "原文"}]}
        with patch.object(server, "TRANSLATION_STORE", store), patch.object(server, "translation_available", return_value=True):
            server.INFERENCE_LOCK.acquire()
            try:
                self.assertEqual(self.client.post("/translate", json=payload).status_code, 409)
            finally:
                server.INFERENCE_LOCK.release()
            with patch.object(server, "TRANSLATOR") as translator, patch.object(server, "stop_worker"):
                translator.translate.side_effect = ValueError("请拆分长句")
                self.assertEqual(self.client.post("/translate", json=payload).status_code, 400)
                self.assertFalse(server.INFERENCE_LOCK.locked())

    def test_text_is_forwarded_without_keyword_filtering(self):
        store = Mock(); store.status.return_value = {"weights_ready": True}
        payload = {"lines": [{"id": "a", "text": "セックスという言葉を翻訳する。"}]}
        with patch.object(server, "TRANSLATION_STORE", store), patch.object(server, "translation_available", return_value=True), \
                patch.object(server, "TRANSLATOR") as translator, patch.object(server, "stop_worker"):
            translator.translate.return_value = [{**payload["lines"][0], "translation": "翻译这个词。"}]
            response = self.client.post("/translate", json=payload)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(translator.translate.call_args.args[0].lines[0].text, payload["lines"][0]["text"])

    def test_cpu_tokenization_uses_language_tokens_and_preserves_empty_rows(self):
        with tempfile.TemporaryDirectory() as cache:
            spec = TRANSLATION_SPECS["m2m100-418m-int8"]
            directory = populate(cache, spec)
            translator = LocalTranslator(); translator.key = str(directory)
            translator.tokenizer = Mock(); translator.tokenizer.encode.return_value = ["▁test"]
            translator.tokenizer.decode.return_value = "译文"
            translator.model = Mock(); translator.model.translate_batch.return_value = [SimpleNamespace(hypotheses=[["__zh__", "▁translation", "</s>"]])]
            request = TranslationRequest(lines=[{"id": "a", "text": "test"}, {"id": "b", "text": " "}])
            result = translator.translate(request, cache)
            self.assertEqual([item["translation"] for item in result], ["译文", ""])
            args, options = translator.model.translate_batch.call_args
            self.assertEqual(args[0], [["__ja__", "▁test", "</s>"]])
            self.assertEqual(options["target_prefix"], [["__zh__"]])
            self.assertEqual(options["max_input_length"], 0)
            translator.tokenizer.encode.return_value = ["x"] * 481
            with self.assertRaisesRegex(ValueError, "未截断"):
                translator.translate(TranslationRequest(lines=[{"id": "long", "text": "longer text"}]), cache)
            self.assertEqual(translator.model.translate_batch.call_count, 1)

    def test_refresh_recomputes_without_inflating_cache_and_failure_preserves_prior_result(self):
        translator = LocalTranslator()
        request = TranslationRequest(lines=[{"id": "a", "text": "原文"}])
        original = [{"id": "a", "text": "原文", "translation": "旧译文"}]
        fresh = [{"id": "a", "text": "原文", "translation": "新译文"}]
        with patch.object(translator, "_translate", side_effect=[original, fresh, RuntimeError("failed")]) as infer:
            self.assertEqual(translator.translate(request, "cache"), original)
            translator.translate(request, "cache")
            self.assertTrue(translator.cache_hit)
            self.assertEqual(infer.call_count, 1)
            refresh = request.model_copy(update={"refresh": True})
            self.assertEqual(translator.translate(refresh, "cache"), fresh)
            self.assertFalse(translator.cache_hit)
            self.assertEqual(translator._result_chars, len("原文新译文"))
            with self.assertRaisesRegex(RuntimeError, "failed"):
                translator.translate(refresh, "cache")
            self.assertEqual(translator.translate(request, "cache"), fresh)
            self.assertTrue(translator.cache_hit)
            self.assertEqual(len(translator._results), 1)


if __name__ == "__main__":
    unittest.main()
