"""Check comparison math independently of model output or downloads."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
import json

from evaluate import compare_lines, edit_alignment, normalize, score, validate_timestamps, write_reports
from backend.models import decoding_options


class ComparisonTests(unittest.TestCase):
    def test_japanese_normalization_keeps_meaningful_characters(self):
        self.assertEqual(normalize("　ﾐｬﾝﾏｰ、から 来ました。\n"), "ミャンマーから来ました")
        self.assertNotEqual(normalize("友だち"), normalize("友達"))
        self.assertNotEqual(normalize("ハイ"), normalize("はい"))

    def test_known_edit_counts(self):
        metric = score("kitten", "sitting")
        self.assertEqual((metric["substitutions"], metric["deletions"], metric["insertions"]), (2, 0, 1))
        self.assertEqual(metric["cer"], 0.5)

    def test_missing_and_extra_speech(self):
        self.assertEqual(score("こんにちは", "")["cer"], 1)
        self.assertGreater(score("あ", "あいうえお")["cer"], 1)
        with self.assertRaises(ValueError):
            score("。", "あ")

    def test_alignment_reconstructs_both_inputs(self):
        for reference, hypothesis in [("", "abc"), ("abc", ""), ("あいう", "あえうお"),
                                      ("こんにちはこんにちは", "こんにちは")]:
            edits = edit_alignment(reference, hypothesis)
            self.assertEqual("".join(edit[2] for edit in edits), reference)
            self.assertEqual("".join(edit[3] for edit in edits), hypothesis)

    def test_sentence_alignment_exposes_omitted_utterance(self):
        rows = compare_lines(["こんにちは。", "私はハイです。"], "こんにちは。")
        self.assertTrue(rows[0]["exact_after_normalization"])
        self.assertEqual(rows[1]["aligned_recognition"], "")
        self.assertFalse(rows[1]["exact_after_normalization"])

    def test_punctuation_is_scored_separately(self):
        self.assertEqual(score("はい。", "はい")["cer"], 0)
        self.assertGreater(score("はい。", "はい", False)["cer"], 0)

    def test_timestamp_validation_checks_words_and_milliseconds(self):
        data = {"duration": 1, "segments": [{"startMs": 0, "endMs": 1000,
                 "words": [{"startMs": 900, "endMs": 1000}]}]}
        validate_timestamps(data)
        data["segments"][0]["words"][0]["endMs"] = 2000
        with self.assertRaises(ValueError):
            validate_timestamps(data)

    def test_distilled_model_never_enters_incompatible_native_word_alignment(self):
        self.assertFalse(decoding_options("kotoba-v2")["word_timestamps"])
        self.assertTrue(decoding_options("large-v3")["word_timestamps"])

    def test_dataset_report_stays_with_its_own_manifest(self):
        with TemporaryDirectory() as temporary:
            base = Path(temporary)
            run_dir = base / "runs" / "test-only"
            run_dir.mkdir(parents=True)
            manifest = {"publisher": "Test fixture", "source_page": "https://example.com/",
                        "reference_url": "https://example.com/text", "terms": "https://example.com/terms", "clips": []}
            run = {"status": "running", "started_at": "test-only", "models": [], "results": []}
            write_reports(run_dir, run, manifest, base)
            latest = json.loads((base / "latest-run.json").read_text(encoding="utf-8"))
            self.assertEqual(latest["run"], "runs/test-only")
            self.assertIn("Test fixture", (run_dir / "report.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
