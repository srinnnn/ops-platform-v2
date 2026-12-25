import csv
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from brand_image_import import build_manifest, load_profile, main


class BrandImageImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.images = self.root / "images"
        self.images.mkdir()
        self.table = self.root / "products.csv"
        self.profile = {
            "brand_code": "SAMPLE", "match_mode": "url_basename", "url_separator": "",
            "columns": {"sku": "货号", "name": "商品名称", "image_urls": ["图片网址"],
                        "color": "颜色"},
        }

    def products(self, rows):
        with self.table.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=["货号", "商品名称", "图片网址", "颜色"])
            writer.writeheader()
            writer.writerows(rows)

    def test_same_image_can_belong_to_two_skus(self):
        (self.images / "shared.jpg").write_bytes(b"image")
        self.products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://x/a/shared.jpg?ver=1", "颜色": "黑"},
            {"货号": "A2", "商品名称": "鞋 B", "图片网址": "https://x/a/shared.jpg?ver=1", "颜色": "白"},
        ])
        manifest, audit = build_manifest(self.profile, self.table, self.images)
        self.assertEqual([row["product_id"] for row in manifest], ["A1", "A2"])
        self.assertEqual([row["source_path"] for row in manifest], ["shared.jpg", "shared.jpg"])
        self.assertNotEqual(audit[0]["proposed_filename"], audit[1]["proposed_filename"])
        self.assertTrue(all(row["status"] == "可处理" for row in audit))

    def test_ambiguous_local_basename_is_not_guessed(self):
        for folder in ("one", "two"):
            location = self.images / folder
            location.mkdir()
            (location / "shared.jpg").write_bytes(b"image")
        self.products([{"货号": "A1", "商品名称": "鞋", "图片网址": "https://x/shared.jpg"}])
        manifest, audit = build_manifest(self.profile, self.table, self.images)
        self.assertEqual(manifest, [])
        self.assertIn("2 个本地文件", audit[0]["detail"])

    def test_download_map_matches_renamed_file(self):
        (self.images / "renamed.png").write_bytes(b"image")
        self.products([{"货号": "A1", "商品名称": "鞋", "图片网址": "https://x/original.png"}])
        download_map = self.root / "download_map.csv"
        with download_map.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=["image_url", "source_path"])
            writer.writeheader()
            writer.writerow({"image_url": "https://x/original.png", "source_path": "renamed.png"})
        self.profile["match_mode"] = "download_map"
        manifest, audit = build_manifest(self.profile, self.table, self.images, download_map)
        self.assertEqual(manifest[0]["source_path"], "renamed.png")
        self.assertEqual(audit[0]["status"], "可处理")

    def test_missing_file_stays_for_review(self):
        (self.images / "other.jpg").write_bytes(b"image")
        self.products([{"货号": "A1", "商品名称": "鞋", "图片网址": "https://x/missing.jpg"}])
        manifest, audit = build_manifest(self.profile, self.table, self.images)
        self.assertFalse(manifest)
        self.assertEqual(audit[0]["status"], "待核对")
        self.assertTrue(any(row["detail"] == "本地图片未被商品表关联" for row in audit))

    def test_distinct_urls_with_same_name_require_explicit_map(self):
        (self.images / "same.jpg").write_bytes(b"image")
        self.products([
            {"货号": "A1", "商品名称": "鞋 A", "图片网址": "https://a/same.jpg"},
            {"货号": "A2", "商品名称": "鞋 B", "图片网址": "https://b/same.jpg"},
        ])
        manifest, audit = build_manifest(self.profile, self.table, self.images)
        self.assertFalse(manifest)
        self.assertTrue(all(row["status"] == "待核对" for row in audit[:2]))

    def test_source_column_supports_a_brand_without_urls(self):
        (self.images / "one.jpg").write_bytes(b"image")
        self.profile["match_mode"] = "source_column"
        self.profile["columns"] = {"sku": "货号", "name": "商品名称",
                                   "image_urls": [], "source_path": "文件名"}
        with self.table.open("w", encoding="utf-8-sig", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=["货号", "商品名称", "文件名"])
            writer.writeheader()
            writer.writerow({"货号": "A1", "商品名称": "鞋", "文件名": "one.jpg"})
        manifest, audit = build_manifest(self.profile, self.table, self.images)
        self.assertEqual(manifest[0]["product_id"], "A1")
        self.assertEqual(audit[0]["status"], "可处理")

    def test_bad_profile_rejected(self):
        config = self.root / "profile.json"
        config.write_text('{"brand_code":"SAMPLE","match_mode":"guess","columns":{}}', encoding="utf-8")
        with self.assertRaises(ValueError):
            load_profile(config)

    def test_cli_writes_audit_but_not_manifest_when_incomplete(self):
        (self.images / "other.jpg").write_bytes(b"image")
        self.products([{"货号": "A1", "商品名称": "鞋", "图片网址": "https://x/missing.jpg"}])
        config = self.root / "profile.json"
        config.write_text(json.dumps(self.profile, ensure_ascii=False), encoding="utf-8")
        manifest = self.root / "manifest.csv"
        arguments = ["brand_image_import.py", "--profile", str(config),
                     "--products", str(self.table), "--images", str(self.images),
                     "--manifest", str(manifest)]
        with patch("sys.argv", arguments):
            self.assertEqual(main(), 2)
        self.assertFalse(manifest.exists())
        self.assertTrue((self.root / "manifest_audit.csv").is_file())


if __name__ == "__main__":
    unittest.main()
