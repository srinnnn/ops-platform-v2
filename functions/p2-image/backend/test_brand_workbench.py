import csv
import io
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from dam_vector_store import collect_images
from image_naming_ui.server import (
    brand_review_image, brand_review_results, copy_brand_review, create_brand_review,
    enrich_brand_review, latest_brand_review,
)


class BrandWorkbenchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.images = self.root / "images"
        self.images.mkdir()
        Image.new("RGB", (8, 8), color=(255, 0, 0)).save(self.images / "shared.jpg")
        self.original = (self.images / "shared.jpg").read_bytes()
        self.products = self.root / "products.csv"
        self.profile = self.root / "sample.json"
        self.profile.write_text(json.dumps({
            "brand_code": "SAMPLE", "match_mode": "url_basename",
            "columns": {"sku": "货号", "name": "商品名称", "image_urls": ["图片网址"]},
        }, ensure_ascii=False), encoding="utf-8")
        self.reviews = self.root / "reviews"
        self.output = self.root / "output"
        self.output.mkdir()

    def write_products(self, rows):
        with self.products.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=["货号", "商品名称", "图片网址"])
            writer.writeheader()
            writer.writerows(rows)

    def test_same_image_two_skus_reaches_named_vector_input(self):
        self.write_products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/shared.jpg"},
            {"货号": "A2", "商品名称": "鞋 B", "图片网址": "https://x/shared.jpg"},
        ])
        review = create_brand_review(self.profile, self.products, self.images, None, self.reviews)
        self.assertTrue(review["ready"])
        self.assertEqual(review["matched"], 2)
        self.assertEqual(latest_brand_review(self.reviews), review["batch"])
        saved = brand_review_results(review["batch"], batch_root=self.reviews)
        self.assertEqual((saved["matched"], saved["typed"], saved["vision_ready"]), (2, 0, False))
        self.assertEqual({row["sku"] for row in saved["rows"]}, {"A1", "A2"})
        self.assertTrue((self.reviews / review["batch"] / "audit.csv").is_file())
        named, count = copy_brand_review(review["batch"], self.reviews, self.output)
        self.assertEqual(count, 2)
        photos = list(named.glob("*.jpg"))
        self.assertEqual(len(photos), 2)
        self.assertTrue(all(path.read_bytes() == self.original for path in photos))
        self.assertTrue((named / "naming_preview.csv").is_file())
        items = collect_images(named, named / "naming_preview.csv")
        self.assertEqual({metadata["product_id"] for _, metadata in items}, {"A1", "A2"})
        self.assertEqual((self.images / "shared.jpg").read_bytes(), self.original)
        with self.assertRaisesRegex(ValueError, "已复制完成"):
            copy_brand_review(review["batch"], self.reviews, self.output)

    def test_brand_result_image_has_thumbnail_and_original(self):
        Image.new("RGB", (400, 200), color=(255, 0, 0)).save(self.images / "shared.jpg")
        self.write_products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/shared.jpg"},
        ])
        review = create_brand_review(self.profile, self.products, self.images, None, self.reviews)
        thumbnail, content_type = brand_review_image(
            review["batch"], "shared.jpg", batch_root=self.reviews)
        self.assertEqual(content_type, "image/jpeg")
        with Image.open(io.BytesIO(thumbnail)) as image:
            self.assertLessEqual(max(image.size), 160)
        original, content_type = brand_review_image(
            review["batch"], "shared.jpg", full=True, batch_root=self.reviews)
        self.assertEqual(content_type, "image/jpeg")
        self.assertEqual(original, (self.images / "shared.jpg").read_bytes())
        with self.assertRaisesRegex(ValueError, "source_path"):
            brand_review_image(review["batch"], "../products.csv", batch_root=self.reviews)

    def test_issues_block_copy_and_leave_originals_unchanged(self):
        self.write_products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/missing.jpg"},
        ])
        review = create_brand_review(self.profile, self.products, self.images, None, self.reviews)
        self.assertFalse(review["ready"])
        self.assertGreater(review["issues"], 0)
        self.assertFalse((self.reviews / review["batch"] / "manifest.csv").exists())
        with self.assertRaises(ValueError):
            copy_brand_review(review["batch"], self.reviews, self.output)
        self.assertEqual(list(self.output.iterdir()), [])
        self.assertEqual((self.images / "shared.jpg").read_bytes(), self.original)

    def test_changed_product_table_requires_new_review(self):
        self.write_products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/shared.jpg"},
        ])
        review = create_brand_review(self.profile, self.products, self.images, None, self.reviews)
        self.assertTrue(review["ready"])
        self.write_products([
            {"货号": "A2", "商品名称": "鞋 B", "图片网址": "https://x/shared.jpg"},
        ])
        with self.assertRaisesRegex(ValueError, "重新核对"):
            copy_brand_review(review["batch"], self.reviews, self.output)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_exact_skus_share_visual_analysis_without_changing_association(self):
        self.write_products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/shared.jpg"},
            {"货号": "A2", "商品名称": "鞋 B", "图片网址": "https://x/shared.jpg"},
        ])
        review = create_brand_review(self.profile, self.products, self.images, None, self.reviews)
        calls = []

        def analyze(path, provider, model):
            calls.append((path, provider, model))
            return {"image_type": "PRODUCT", "view": "SIDE", "detail_part": "",
                    "composition": "CENTERED", "tone": "LIGHT", "description": "侧面商品图"}

        result = enrich_brand_review(review["batch"], "qwen", "qwen3-vl-plus",
                                     self.reviews, analyzer=analyze)
        self.assertEqual((result["total"], result["failed"]), (1, 0))
        saved = brand_review_results(review["batch"], batch_root=self.reviews)
        self.assertEqual((saved["matched"], saved["typed"], saved["viewed"]), (2, 2, 2))
        self.assertTrue(saved["vision_ready"])
        self.assertEqual(len(calls), 1)
        again = enrich_brand_review(review["batch"], "qwen", "qwen3-vl-plus",
                                    self.reviews, analyzer=analyze)
        self.assertEqual(again["reused"], 1)
        self.assertEqual(len(calls), 1)
        named, count = copy_brand_review(review["batch"], self.reviews, self.output)
        self.assertEqual(count, 2)
        with (named / "naming_preview.csv").open(encoding="utf-8-sig", newline="") as handle:
            rows = list(csv.DictReader(handle))
        self.assertEqual({row["product_id"] for row in rows}, {"A1", "A2"})
        self.assertTrue(all(row["image_type"] == "PRODUCT" and row["view"] == "SIDE"
                            for row in rows))
        self.assertTrue(all("侧面商品图" in row["semantic_description"] for row in rows))

    def test_image_change_after_visual_analysis_blocks_copy(self):
        self.write_products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/shared.jpg"},
        ])
        review = create_brand_review(self.profile, self.products, self.images, None, self.reviews)
        enrich_brand_review(review["batch"], "qwen", "qwen3-vl-plus", self.reviews,
                            analyzer=lambda *_: {"image_type": "PRODUCT"})
        Image.new("RGB", (8, 8), color=(0, 0, 255)).save(self.images / "shared.jpg")
        with self.assertRaisesRegex(ValueError, "图片内容.*变化"):
            copy_brand_review(review["batch"], self.reviews, self.output)


if __name__ == "__main__":
    unittest.main()
