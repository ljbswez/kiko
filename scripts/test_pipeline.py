import unittest
from scripts.evaluate_pipeline import compare_branches, loopback_url


class PipelineTests(unittest.TestCase):
    def test_only_japanese_and_branch_identity_are_sent_to_translation(self):
        sent = []
        def translate(payload):
            sent.append(payload)
            return {"lines": [{**payload["lines"][0], "translation": "译文"}]}
        branches = compare_branches(["日文。", "原文。"], {"segments": [{"text": "识别日文。"}], "reference_chinese": "禁止泄露的参考"}, translate)
        self.assertEqual(sent[0]["lines"], [{"id": "reference", "text": "日文。原文。"}])
        self.assertEqual(sent[1]["lines"][0]["text"], "识别日文。")
        self.assertNotIn("禁止泄露", str(sent))
        self.assertEqual(branches["recognized"]["chinese"], "译文")

    def test_empty_asr_and_mismatched_translation_are_rejected(self):
        with self.assertRaises(ValueError):
            compare_branches(["日文"], {"segments": []}, lambda payload: {})
        with self.assertRaises(ValueError):
            compare_branches(["日文"], {"segments": [{"text": "日文"}]}, lambda payload: {"lines": [{"id": "wrong", "text": "日文", "translation": "译文"}]})

    def test_remote_endpoints_and_credentials_are_rejected(self):
        self.assertEqual(loopback_url("http://127.0.0.1:8787/"), "http://127.0.0.1:8787")
        for url in ["https://example.com", "http://127.0.0.1.example.com", "http://user:pass@localhost", "http://localhost/#token"]:
            with self.assertRaises(ValueError):
                loopback_url(url)
