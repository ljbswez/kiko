"""Validation of context, glossary, output alignment, retries and process boundaries."""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from pydantic import ValidationError

from backend import llama_runtime
from backend.translation import (ContextLine, GlossaryTerm, LocalTranslator, SAKURA_ID,
                                 TranslationRequest, TranslationStore, TRANSLATION_SPECS, numeric_values, quality_issues, severe_issues)
from backend.test_distribution import populate


class TranslationQualityTests(unittest.TestCase):
    def request(self, **options):
        return TranslationRequest(model=SAKURA_ID, lines=[{"id": "a", "text": "美咲は鍵を忘れた。"}], **options)

    def test_sakura_rejects_wrong_direction_and_m2m_rejects_unsupported_glossary(self):
        with self.assertRaises(ValidationError):
            self.request(target="en")
        with self.assertRaises(ValidationError):
            TranslationRequest(lines=[{"id": "a", "text": "名前"}], glossary=[{"source": "名前", "target": "姓名"}])
        with self.assertRaises(ValidationError):
            self.request(glossary=[{"source": "美咲", "target": "美咲"}] * 2)
        with self.assertRaises(ValidationError):
            self.request(before=[{"text": "x"}] * 4)

    def test_prompt_contains_neighbors_terms_and_only_the_target_input_section(self):
        translator = LocalTranslator()
        request = self.request(before=[{"text": "彼女の名前は美咲だ。", "translation": "她叫美咲。"}],
            after=[{"text": "部屋に入れない。"}], glossary=[{"source": "美咲", "target": "美咲", "note": "女角色"}])
        messages = translator.sakura_messages(request)
        user = messages[1]["content"]
        self.assertIn("历史翻译：\n她叫美咲。", user)
        self.assertIn("美咲->美咲 #女角色", user)
        self.assertTrue(user.endswith(request.lines[0].text))
        self.assertIn("不要混淆使役态和被动态", messages[0]["content"])

    def test_multiline_mapping_preserves_ids_blank_lines_and_originals(self):
        translator = LocalTranslator(); translator.llama = Mock()
        translator.llama.complete.return_value = "美咲忘了钥匙。\n进不了房间。\n请等五分钟。"
        request = TranslationRequest(model=SAKURA_ID, lines=[{"id": "a", "text": "美咲は鍵を忘れた。\n\n部屋に入れない。"},
                                                          {"id": "b", "text": "五分待って。"}])
        result = translator.translate_sakura(request)
        self.assertEqual([item["id"] for item in result], ["a", "b"])
        self.assertEqual(result[0]["translation"], "美咲忘了钥匙。\n\n进不了房间。")
        self.assertEqual(result[0]["text"], request.lines[0].text)

    def test_misaligned_batch_retries_then_splits_without_dropping_rows(self):
        translator = LocalTranslator(); translator.llama = Mock()
        translator.llama.complete.side_effect = ["只给一句", "还是一句", "第一句译文", "第二句译文"]
        request = TranslationRequest(model=SAKURA_ID, lines=[{"id": "1", "text": "一つ目。"}, {"id": "2", "text": "二つ目。"}])
        result = translator.translate_sakura(request)
        self.assertEqual([item["translation"] for item in result], ["第一句译文", "第二句译文"])
        self.assertEqual(translator.llama.complete.call_count, 4)

    def test_repeated_symbols_are_retried_and_never_returned_as_success(self):
        translator = LocalTranslator(); translator.llama = Mock()
        translator.llama.complete.return_value = '“' * 40
        with self.assertRaisesRegex(ValueError, "异常"):
            translator.translate_sakura(self.request())
        self.assertEqual(translator.llama.complete.call_count, 2)

    def test_number_and_glossary_changes_warn_but_do_not_block_adult_vocabulary(self):
        issues = quality_issues("美咲は30分待った。", "美子等了20分钟。", [GlossaryTerm(source="美咲", target="美咲")])
        self.assertTrue(any("数字" in issue for issue in issues))
        self.assertTrue(any("术语" in issue for issue in issues))
        self.assertFalse(severe_issues(issues))
        self.assertEqual(quality_issues("コンドームを使ってください。", "请使用安全套。"), [])
        self.assertTrue(severe_issues(quality_issues("原文", '“' * 30)))

    def test_japanese_and_chinese_number_spellings_match_but_missing_quantities_warn(self):
        self.assertEqual(numeric_values("二千四百八十円と三千円"), [2480.0, 3000.0])
        self.assertEqual(numeric_values("2,480日元和3000日元"), [2480.0, 3000.0])
        self.assertEqual(numeric_values("二人と三つ"), [2.0, 3.0])
        self.assertEqual(numeric_values("两人和三个"), [2.0, 3.0])
        self.assertEqual(numeric_values("一天吃两次，一次一粒"), numeric_values("一日に二回、一回一錠"))
        self.assertTrue(any("数字" in issue for issue in quality_issues("一日二回、一回一錠", "每日服用两次")))

    def test_cached_weights_without_runtime_are_not_ready_and_can_be_prepared(self):
        with tempfile.TemporaryDirectory() as cache:
            spec = TRANSLATION_SPECS[SAKURA_ID]
            directory = populate(cache, spec)
            store = TranslationStore(cache)
            with patch("backend.translation.runtime_available", return_value=False):
                self.assertFalse(store.ready(SAKURA_ID))
            with patch("backend.translation.runtime_available", return_value=True):
                self.assertFalse(store.ready(SAKURA_ID))  # A nonempty partial GGUF must not pass.
            (directory / spec["files"][0]).unlink()


class LlamaRuntimeTests(unittest.TestCase):
    def test_internal_http_is_loopback_and_authenticated(self):
        runtime = llama_runtime.LlamaRuntime(); runtime.url = "http://127.0.0.1:19000"; runtime.key = "test-key"
        source = Mock(); source.__enter__ = Mock(return_value=source); source.__exit__ = Mock(return_value=False)
        source.read.return_value = b'{"status":"ok"}'
        runtime.opener = Mock(); runtime.opener.open.return_value = source
        self.assertEqual(runtime.request("/health"), {"status": "ok"})
        request = runtime.opener.open.call_args.args[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:19000/health")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-key")
        runtime.stop()

    def test_own_process_is_stopped_and_handles_cleared(self):
        runtime = llama_runtime.LlamaRuntime(); process = Mock(); process.poll.return_value = None
        runtime.process = process; runtime.log = Mock(); log = runtime.log
        runtime.stop(); process.terminate.assert_called_once(); log.close.assert_called_once()
        self.assertIsNone(runtime.process); self.assertIsNone(runtime.key)
        runtime.stop(); process.terminate.assert_called_once()

    def test_context_overflow_and_truncated_output_do_not_pass(self):
        runtime = llama_runtime.LlamaRuntime(); runtime.request = Mock(side_effect=[{"prompt": "long"}, {"tokens": [0] * 7000}])
        with self.assertRaisesRegex(ValueError, "未截断"):
            runtime.complete([{"role": "user", "content": "原文"}])
        runtime.request = Mock(side_effect=[{"prompt": "short"}, {"tokens": [1]}, {"choices": [{"finish_reason": "length", "message": {"content": "半句"}}]}])
        with self.assertRaisesRegex(ValueError, "截断"):
            runtime.complete([{"role": "user", "content": "原文"}])


if __name__ == "__main__":
    unittest.main()
