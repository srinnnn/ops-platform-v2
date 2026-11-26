"""Regression tests for structured actual-price questions."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from price_store import answer_price_question, import_price_file


class PriceQuestionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.database = root / "prices.sqlite"
        source = root / "products.csv"
        source.write_text(
            "SKU,品牌,商品名称,吊牌价,实际售价\n"
            "A,测试品牌,商品甲,349,166.32\n"
            "B,测试品牌,商品乙,399,300.00\n"
            "C,测试品牌,商品丙,499,368.72\n",
            encoding="utf-8",
        )
        import_price_file(self.database, source)

    def test_exact_actual_price_does_not_fall_through_to_image_search(self) -> None:
        answer = answer_price_question(self.database, "实际售价是166.32的")
        self.assertEqual(answer["kind"], "actual_price_filter")
        self.assertEqual(answer["total"], 1)
        self.assertEqual(answer["results"][0]["sku"], "A")

        missing = answer_price_question(self.database, "实际售价是116.32的")
        self.assertEqual(missing["kind"], "actual_price_filter")
        self.assertEqual(missing["total"], 0)

    def test_price_boundaries_use_latest_structured_price(self) -> None:
        within = answer_price_question(self.database, "实际售价在300元以内的")
        below = answer_price_question(self.database, "实际售价低于300元的")
        self.assertEqual([row["sku"] for row in within["results"]], ["A", "B"])
        self.assertEqual([row["sku"] for row in below["results"]], ["A"])

        update = Path(self.temporary.name) / "activity.csv"
        update.write_text("SKU,实际售价\nA,319.00\n", encoding="utf-8")
        import_price_file(self.database, update)
        latest = answer_price_question(self.database, "实际售价是166.32的")
        self.assertEqual(latest["total"], 0)
        self.assertEqual(answer_price_question(self.database, "实际售价高于300元")["total"], 2)

    def test_existing_product_question_is_unchanged(self) -> None:
        answer = answer_price_question(self.database, "A的实际售价是多少")
        self.assertEqual(answer["kind"], "current_price")
        self.assertEqual(answer["results"][0]["actual_price"], "166.32")

    def test_unimplemented_combined_product_filter_is_not_silently_ignored(self) -> None:
        self.assertIsNone(answer_price_question(self.database, "跑鞋实际售价低于300元"))


if __name__ == "__main__":
    unittest.main()
