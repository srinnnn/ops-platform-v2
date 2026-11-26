from __future__ import annotations

import unittest

import numpy as np

from dam_metadata_semantic import MetadataSemanticMatcher
from dam_query_parser import parse_query


ROWS = [
    {"product_id": "SKU-PANTS", "color": "BLACK", "category": "下装",
     "subcategory": "软壳冲锋裤", "image_type": "MODEL", "view": "FRONT"},
    {"product_id": "SKU-COAT", "color": "OFFWHITE", "category": "上装",
     "subcategory": "连帽软壳外套", "image_type": "MODEL", "view": "FRONT"},
    {"product_id": "SKU-JACKET", "color": "BROWNYELLOW", "category": "上装",
     "subcategory": "三合一冲锋衣", "image_type": "DETAIL", "view": "SIDE",
     "detail_part": "COLLAR"},
]


class QueryParserTests(unittest.TestCase):
    def test_black_coat_becomes_strict_metadata(self) -> None:
        result = parse_query("黑色外套", ROWS)
        self.assertEqual(result["filters"]["color"], ["BLACK"])
        self.assertEqual(set(result["filters"]["subcategory"]), {"连帽软壳外套", "三合一冲锋衣"})
        self.assertEqual(result["visual_query"], "")

    def test_visual_remainder_is_preserved(self) -> None:
        result = parse_query("米白色正面模特图，站在户外", ROWS)
        self.assertEqual(result["filters"]["color"], ["OFFWHITE"])
        self.assertEqual(result["filters"]["view"], ["FRONT"])
        self.assertEqual(result["filters"]["image_type"], ["MODEL"])
        self.assertEqual(result["visual_query"], "站在户外")

    def test_exact_subcategory_is_not_widened(self) -> None:
        result = parse_query("米白色连帽软壳外套", ROWS)
        self.assertEqual(result["filters"]["subcategory"], ["连帽软壳外套"])
        self.assertNotIn("detail_part", result["filters"])

    def test_beige_alias_uses_catalog_offwhite(self) -> None:
        result = parse_query("米色外套", ROWS)
        self.assertEqual(result["filters"]["color"], ["OFFWHITE"])
        self.assertEqual(result["visual_query"], "")

    def test_detail_part(self) -> None:
        result = parse_query("领口细节图", ROWS)
        self.assertEqual(result["filters"]["detail_part"], ["COLLAR"])
        self.assertEqual(result["filters"]["image_type"], ["DETAIL"])

    def test_plain_visual_query_has_no_filters(self) -> None:
        result = parse_query("户外运动感", ROWS)
        self.assertEqual(result["filters"], {})
        self.assertEqual(result["visual_query"], "户外运动感")

    def test_conflicting_colors(self) -> None:
        result = parse_query("黑色白色外套", ROWS)
        self.assertTrue(any("颜色" in issue for issue in result["issues"]))

    def test_multiple_products_are_explicitly_unsupported(self) -> None:
        result = parse_query("黑色外套和灰色裤子", ROWS)
        self.assertTrue(any("多个产品" in issue for issue in result["issues"]))

    def test_semantic_match_is_added_as_strict_filter(self) -> None:
        vectors = {
            "奶油色": [1.0, 0.0, 0.0], "米白色": [0.99, 0.05, 0.0],
            "黑色": [0.1, 0.99, 0.0], "棕黄色": [0.1, 0.0, 0.99],
        }
        matcher = MetadataSemanticMatcher(
            {"color": ["BLACK", "BROWNYELLOW", "OFFWHITE"]},
            lambda text: np.asarray(vectors[text], dtype=np.float32),
        )
        result = parse_query("奶油色外套", ROWS, matcher)
        self.assertEqual(result["filters"]["color"], ["OFFWHITE"])
        semantic = [item for item in result["recognized_conditions"]
                    if item.get("match_type") == "semantic"]
        self.assertEqual(semantic[0]["term"], "奶油色")
        self.assertEqual(result["visual_query"], "")

    def test_semantic_match_rejects_ambiguous_result(self) -> None:
        vectors = {
            "咖啡色": [1.0, 0.0], "米白色": [0.91, 0.41],
            "黑色": [0.90, 0.43], "棕黄色": [0.90, 0.42],
        }
        matcher = MetadataSemanticMatcher(
            {"color": ["BLACK", "BROWNYELLOW", "OFFWHITE"]},
            lambda text: np.asarray(vectors[text], dtype=np.float32),
        )
        result = parse_query("咖啡色外套", ROWS, matcher)
        self.assertNotIn("color", result["filters"])
        self.assertIn("咖啡色", result["visual_query"])

    def test_color_inside_longer_phrase_is_not_taken_as_single_character_alias(self) -> None:
        result = parse_query("象牙白外套", ROWS)
        self.assertNotIn("color", result["filters"])
        self.assertIn("象牙白", result["visual_query"])


if __name__ == "__main__":
    unittest.main()
