"""Reject promotion when validation, provenance, or manual review is incomplete."""

import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("verification_report", Path(__file__).with_name("verify.py"))
verification = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verification)


class PromotionTests(unittest.TestCase):
    def rows(self, errors):
        return [{"clip_id": "one", "score": {"errors": errors, "reference_characters": 1000, "cer": errors / 1000},
                 "response": {"quality_checks": []}}]

    def test_development_metrics_can_never_promote(self):
        results = {"turbo": self.rows(200), "repair": self.rows(160), "cross_model": self.rows(140)}
        self.assertFalse(verification.promotion_gate(results, "development", True, True)["passed"])

    def test_higher_confidence_is_not_a_substitute_for_lower_cer(self):
        results = {"turbo": self.rows(200), "repair": self.rows(140), "cross_model": self.rows(150)}
        gate = verification.promotion_gate(results, "validation", True, True)
        self.assertFalse(gate["passed"])
        self.assertFalse(gate["checks"]["better_than_repair"])

    def test_review_and_fallback_failure_block_otherwise_good_metrics(self):
        results = {"turbo": self.rows(200), "repair": self.rows(160), "cross_model": self.rows(140)}
        self.assertFalse(verification.promotion_gate(results, "validation", True, False)["passed"])
        self.assertTrue(verification.promotion_gate(results, "validation", True, True)["passed"])
        results["cross_model"][0]["response"]["quality_checks"] = [{"whisper": {"error": "missing model"}}]
        self.assertFalse(verification.promotion_gate(results, "validation", True, True)["passed"])

    def test_three_recordings_require_new_readers_and_actual_speech(self):
        manifest = {"clips": [{"reader": f"reader-{i}", "duration_seconds": 600, "human": True,
                    "continuous": True, "spoken_language": "ja", "kind": "reading",
                    "audio_url": "https://example.invalid/audio", "reference_url": "https://example.invalid/text"} for i in range(3)]}
        self.assertFalse(verification.validation_materials(manifest))
        manifest["clips"][0]["kind"] = "speech"
        self.assertTrue(verification.validation_materials(manifest))
        manifest["clips"][0]["reader"] = "ekzemplaro"
        self.assertFalse(verification.validation_materials(manifest))

    def test_manual_review_is_bound_to_exact_sources_runs_and_windows(self):
        expected = {"manifest_sha256": "abc", "implementation_sha256": {"rules": "def"}, "runs": {"cross_model": "run-a"},
                    "source_verified": False, "windows": {"cross_model:one:0": {}}}
        review = expected | {"source_verified": True, "windows": {"cross_model:one:0": {
            "output_checked": True, "boundaries_checked": True, "no_unread_full_sentence": True}}}
        self.assertTrue(verification.review_complete(review, expected))
        self.assertFalse(verification.review_complete(review | {"runs": {"cross_model": "run-b"}}, expected))
        self.assertFalse(verification.review_complete(review | {"windows": {}}, expected))


if __name__ == "__main__":
    unittest.main()
