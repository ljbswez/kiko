"""Keep recommendations tied to the predeclared improvement gate."""

import unittest
from improvement import improvement_gate


def candidate(first, last):
    return [{"clip_id": "mangan", "score": {"errors": first, "reference_characters": 1364, "cer": first / 1364}},
            {"clip_id": "sennin", "score": {"errors": last, "reference_characters": 2872, "cer": last / 2872}}]


class RecommendationTests(unittest.TestCase):
    def test_reduction_must_reach_ten_percent(self):
        baseline = candidate(201, 509)
        self.assertFalse(improvement_gate(baseline, baseline))
        self.assertFalse(improvement_gate(candidate(190, 450), baseline))
        self.assertTrue(improvement_gate(candidate(189, 450), baseline))
        self.assertTrue(improvement_gate(candidate(180, 450), baseline))

    def test_improved_average_cannot_hide_a_single_clip_regression(self):
        self.assertFalse(improvement_gate(candidate(230, 400), candidate(201, 509)))

    def test_missing_clip_cannot_qualify(self):
        self.assertFalse(improvement_gate(candidate(100, 100)[:1], candidate(201, 509)))


if __name__ == "__main__":
    unittest.main()
