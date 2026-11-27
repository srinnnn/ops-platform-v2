import unittest

from dam_auto_matcher import apply_technology_evidence


PRODUCTS = [
    {"sku": "90851050003", "technology": "Omni-Tech防水透湿"},
    {"sku": "90851050099", "technology": "Omni-Tech防水；Omni-Heat热能反射"},
]


class TechnologyEvidenceTests(unittest.TestCase):
    def test_unique_visible_technology_assigns_sku(self):
        row = {"vision": {"ocr_text": "OMNI-TECH  OMNI-HEAT"}, "match_candidates": []}
        apply_technology_evidence(row, PRODUCTS)
        self.assertEqual(row["sku"], "90851050099")
        self.assertEqual(row["match_method"], "图中文字技术词匹配")

    def test_shared_technology_stays_for_review(self):
        row = {"vision": {"ocr_text": "OMNI-TECH"}, "match_candidates": []}
        apply_technology_evidence(row, PRODUCTS)
        self.assertNotIn("sku", row)
        self.assertEqual(row["technology_evidence"]["status"], "ambiguous")

    def test_conflicting_clip_match_is_not_silently_kept(self):
        row = {"sku": "90851050003", "match_status": "已匹配",
               "vision": {"ocr_text": "Omni-Tech / Omni-Heat"}, "match_candidates": []}
        apply_technology_evidence(row, PRODUCTS)
        self.assertEqual(row["sku"], "")
        self.assertEqual(row["match_status"], "待人工确认")


if __name__ == "__main__":
    unittest.main()
