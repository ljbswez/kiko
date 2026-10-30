"""Check that review cues distinguish ordering problems from valid timing."""

import unittest
from summarize import diagnose, regional_scores


class DiagnosticTests(unittest.TestCase):
    def test_regions_expose_missing_tail_without_losing_global_errors(self):
        first, last = regional_scores("あいうえおかきく", "あいうえ")
        self.assertEqual(first["errors"], 0)
        self.assertEqual(last["errors"], 4)
        self.assertEqual(last["cer"], 1)

    def test_valid_timestamps_and_tail_are_reported(self):
        response = {"duration": 10, "segments": [
            {"startMs": 500, "endMs": 3000, "text": "最初の文章です", "words": []},
            {"startMs": 4000, "endMs": 9500, "text": "最後の文章です", "words": []},
        ]}
        result = diagnose(response, [{"reference": "最後の文章です", "aligned_recognition": "最後の文章です"}])
        self.assertEqual(result["segment_start_order_issues"], [])
        self.assertEqual(result["tail_gap_seconds"], 0.5)
        self.assertEqual(result["longest_internal_gap_seconds"], 1)
        self.assertEqual(result["unmatched_reference_paragraphs"], [])

    def test_unmatched_paragraph_and_repeated_passage_are_review_cues(self):
        text = "これは実際に繰り返されたか確認が必要な長い文章です"
        response = {"duration": 10, "segments": [
            {"startMs": 500, "endMs": 3000, "text": text, "words": []},
            {"startMs": 4000, "endMs": 9500, "text": text, "words": []},
        ]}
        result = diagnose(response, [{"reference": "抜けた文章", "aligned_recognition": ""}])
        self.assertEqual(result["unmatched_reference_paragraphs"], [1])
        self.assertEqual(len(result["repeated_full_segments"]), 1)
        self.assertEqual(len(result["repeated_full_segments"][0]["occurrences"]), 2)


if __name__ == "__main__":
    unittest.main()
