from io import BytesIO
import unittest
from zipfile import ZipFile

from openpyxl import Workbook

from p4.nespresso_engine import inspect_nespresso, review_nespresso


def workbook(*rows, merged=False):
    book = Workbook()
    sheet = book.active
    sheet.title = "报名"
    sheet.append(["规格描述", "商品名称", "商品ID", "报名价"])
    sheet.column_dimensions["B"].hidden = True
    for pid, name, fallback, price in rows:
        sheet.append([fallback, name, pid, price])
    if merged:
        sheet.merge_cells("C2:C3")
    data = BytesIO()
    book.save(data)
    return data.getvalue()


def record(**changes):
    return dict({"marketingId": "M1", "productId": "P1", "activity": "合成活动",
                 "status": "活动中", "spec": "测试 · A", "skuId": "sku1", "price": "10.20"}, **changes)


class RegistrationReview(unittest.TestCase):
    def setUp(self):
        self.raw = workbook(["P1", None, "测试Ａ", 10.2], [None, "双份", None, 20], merged=True)
        self.sheet = inspect_nespresso(self.raw)
        self.mapping = self.sheet["sheets"][0]["suggestion"] | {"sheet": "报名"}

    def run_review(self, *records, **extra):
        params = dict(source_sha256=self.sheet["sha256"], mapping=self.mapping,
                      capture=dict(channel="淘宝直播", collection_complete=True, records=records))
        return review_nespresso(self.raw, **(params | extra))

    def test_hidden_fallback_merged_id_exact_cents_and_export(self):
        self.assertEqual(self.mapping["fallbackNameColumn"], 1)
        preview = inspect_nespresso(self.raw, sheet="报名")
        self.assertTrue(preview["columns"][1]["hidden"])
        result = self.run_review(record(), record(spec="双份", skuId="2", price="19.99",
                                                  activity="=TEST", result="一致", difference=0))
        self.assertEqual(result["counts"], {"一致": 1, "价格不一致": 1})
        self.assertEqual(result["rows"][1]["difference"], -0.01)
        self.assertIn("报名 第3行", result["csv"])
        self.assertIn("'=TEST", result["csv"])

    def test_price_row_cannot_certify_two_skus_in_the_same_registration(self):
        first, second = record(), record(skuId="sku2", spec="测试Ａ")
        for pair in ((first, second), (second, first), (first, {**second, "price": "10.21"})):
            result = self.run_review(*pair)
            self.assertEqual(result["counts"], {"匹配待确认": 2})
            self.assertEqual(result["csv"].count("匹配待确认"), 2)
            for row in result["rows"]:
                self.assertIsNone(row["reference"])
                self.assertIsNone(row["difference"])
                self.assertIsNone(row["expected"])
                self.assertEqual(row["candidates"][0]["key"], "报名:2")
        forced = {row["key"]: "报名:2" for row in result["rows"]}
        self.assertEqual(self.run_review(first, second, overrides=forced)["counts"], {"匹配待确认": 2})

    def test_price_row_scope_is_registration_and_product(self):
        first = record()
        other_registration = record(marketingId="M2", skuId="sku2")
        self.assertEqual(self.run_review(first, other_registration)["counts"], {"一致": 2})
        self.raw = workbook(["P1", "测试A", None, 10.2], ["P2", "测试A", None, 10.2])
        self.sheet = inspect_nespresso(self.raw)
        other_product = record(productId="P2", skuId="sku2")
        self.assertEqual(self.run_review(first, other_product)["counts"], {"一致": 2})

    def test_manual_match_preserves_id_check(self):
        result = self.run_review(record(productId="P2"))
        row = result["rows"][0]
        self.assertEqual(row["result"], "商品ID不一致")
        matched = self.run_review(record(productId="P2"), overrides={row["key"]: "报名:2"})
        self.assertEqual(matched["rows"][0]["result"], "商品ID不一致")
        with self.assertRaisesRegex(ValueError, "人工匹配"):
            self.run_review(record(), overrides={row["key"]: "报名:2"})

    def test_ambiguous_and_missing_id(self):
        self.raw = workbook(["P1", "测试A", None, 7], ["P1", "测试A", None, 10.2],
                            [None, "无编号", None, 10])
        self.sheet = inspect_nespresso(self.raw)
        result = self.run_review(record(), record(spec="无编号", skuId="sku2"))
        self.assertEqual(result["counts"], {"匹配待确认": 1, "商品ID待确认": 1})
        matched = self.run_review(record(), overrides={result["rows"][0]["key"]: "报名:3"})
        self.assertEqual(matched["rows"][0]["result"], "一致")

    def test_single_sku_and_invalid_price(self):
        self.raw = workbook(["P1", "单件", None, 10.2])
        self.sheet = inspect_nespresso(self.raw)
        row = self.run_review(record(singleSku=True, skuId=""))["rows"][0]
        self.assertEqual(row["matchMethod"], "单规格商品ID唯一匹配")
        self.assertEqual(row["result"], "一致")
        self.assertEqual(self.run_review(record(spec="单件", price="10.201"))["counts"], {"数据异常": 1})

    def test_invalid_and_incomplete_inputs(self):
        for bad in [dict(channel="其他", collection_complete=True), dict(channel="淘宝直播", collection_complete=False)]:
            with self.assertRaisesRegex(ValueError, "完整"):
                self.run_review(capture=bad | {"records": [record()]})
        with self.assertRaisesRegex(ValueError, "已变化"):
            self.run_review(record(), source_sha256="0" * 64)
        with self.assertRaisesRegex(ValueError, "同一列"):
            self.run_review(record(), mapping=self.mapping | {"priceColumn": 2})
        with self.assertRaisesRegex(ValueError, "多条记录"):
            self.run_review(record(), record())
        with self.assertRaisesRegex(ValueError, "营销"):
            self.run_review(record(marketingId=""))
        with self.assertRaisesRegex(ValueError, "读取"):
            inspect_nespresso(b"invalid")

    def test_ambiguous_price_grouping_and_conflicting_sku_count(self):
        self.raw = workbook(["P1", "测试A", None, 102])
        self.sheet = inspect_nespresso(self.raw)
        self.assertEqual(self.run_review(record(price="1,02"))["counts"], {"数据异常": 1})
        self.assertEqual(self.run_review(record(price="￥1,002.00"))["rows"][0]["difference"], 900)
        for first, second in [(True, False), (False, True), (True, True)]:
            with self.assertRaisesRegex(ValueError, "多个规格"):
                self.run_review(record(singleSku=first), record(singleSku=second, skuId="sku2"))

    def test_limit_merged_area_before_loading_workbook(self):
        data = BytesIO()
        with ZipFile(data, "w") as archive:
            archive.writestr("xl/worksheets/sheet1.xml", '<worksheet><mergeCell ref="A1:XFD999999"/></worksheet>')
        with self.assertRaisesRegex(ValueError, "合并单元格"):
            inspect_nespresso(data.getvalue())
