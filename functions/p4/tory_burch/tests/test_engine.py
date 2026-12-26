"""Synthetic checks for TB aggregation, the worksheet source and native pivot parts."""

from datetime import date, datetime
from decimal import Decimal
from io import BytesIO
import unittest
from xml.etree.ElementTree import fromstring
from zipfile import ZipFile

from p4.tory_burch.engine import DEFAULT_RULES, HEADERS, build_workbook, summarize


STAMP = datetime(2026, 1, 4, 18, 9, 7)
_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def detail(kind, channel, description, amount, uv, orders):
    headers = HEADERS[kind]
    values = [0] * len(headers)
    values[:5] = ["2025-12-28", channel, description, "001", 2]
    values[headers.index("成交金额")] = amount
    values[headers.index("成交订单数")] = orders
    values[headers.index("下单订单数")] = 99
    values[headers.index("UV")] = uv
    return values


def part(book, name):
    return fromstring(book.read("xl/" + name + ".xml"))


class WeeklySummaryTest(unittest.TestCase):
    def test_uv_keeps_unidentified_and_blank_distinct(self):
        rows = [detail("uv", "unknown", "品专", "0.1", 1, 1),
                detail("uv", "unknown", "订阅号", 0.2, "4", 2),
                detail("uv", None, "", 0, None, 0)]
        rows[0][0] = date(2025, 12, 28)
        rows[1][0] = 20251229
        self.assertEqual(summarize("uv", rows, DEFAULT_RULES), [
            {"channel": "unknown", "amount": "0.3", "uv": 5, "orders": 3},
            {"channel": None, "amount": "0", "uv": None, "orders": 0},
            {"channel": "总计", "amount": "0.3", "uv": 5, "orders": 3},
        ])
        self.assertEqual(summarize("uv", rows[:2], DEFAULT_RULES)[-2],
                         {"channel": None, "amount": None, "uv": None, "orders": None})

    def test_paid_uses_description_prefix_and_bound_rules(self):
        rows = [detail("paid", "品专", description, 1, "2", "0.0")
                for description in ("朋友圈_1", "订阅号", "品专_1", "非朋友圈", "朋友圈_2", None)]
        actual = summarize("paid", rows, DEFAULT_RULES)
        self.assertEqual([(r["channel"], r["uv"]) for r in actual],
                         [("订阅号广告", 2), ("朋友圈广告", 4), ("搜索品专", 2), (None, 4), ("总计", 12)])
        custom = [{"prefix": "朋友圈_1", "channel": "试算"}]
        self.assertEqual(summarize("paid", rows, custom)[0]["channel"], "试算")
        self.assertEqual(summarize("paid", rows, DEFAULT_RULES), actual)
        self.assertTrue(all(len(row) == 25 for row in rows))

    def test_rejects_silently_rounded_totals(self):
        rows = [detail("uv", "甲", "示例", "999999999999999", 0, 0),
                detail("uv", "乙", "示例", "0.1", 0, 0)]
        with self.assertRaisesRegex(ValueError, "精度"):
            summarize("uv", rows, DEFAULT_RULES)

    def test_rejects_bad_inputs_without_echoing_source(self):
        row = detail("paid", "甲", "乙", 1, 2, 3)
        for source in ([], [row[1:]], [row + ["多余列"]]):
            with self.assertRaises(ValueError):
                summarize("paid", source, DEFAULT_RULES)
        for field, bad in [("日期", "2026-02-29"), ("渠道描述", "\x01"),
                           ("成交金额", "=1+2"), ("UV", False), ("成交订单数", "1.5"),
                           ("UV", 1.5), ("成交金额", float("nan")), ("成交金额", "Infinity"),
                           ("成交金额", "1e999999"), ("成交金额", "保密字段")]:
            invalid = row.copy()
            invalid[HEADERS["paid"].index(field)] = bad
            with self.subTest(field=field, bad=bad), self.assertRaises(ValueError) as result:
                build_workbook("paid", [invalid], DEFAULT_RULES, STAMP)
            self.assertNotIn("保密字段", str(result.exception))
        for rules in ([{}], DEFAULT_RULES * 2, [{"prefix": "", "channel": "其他"}]):
            with self.assertRaises(ValueError):
                summarize("paid", [row], rules)


class NativePivotTest(unittest.TestCase):
    def test_sheet_cache_and_pivot_share_typed_source(self):
        for kind, last, group, metric_fields in (("uv", "X", 1, [15, 6, 14]),
                                                  ("paid", "Z", 3, [16, 7, 15])):
            rows = [detail(kind, "乙", "朋友圈_1", "12.34", 2, 1),
                    detail(kind, "甲", "=1+1", "0", 1, None)]
            payload = build_workbook(kind, rows, DEFAULT_RULES, STAMP)
            self.assertEqual(payload, build_workbook(kind, rows, DEFAULT_RULES, STAMP))
            with self.subTest(kind=kind), ZipFile(BytesIO(payload)) as book:
                self.assertIsNone(book.testzip())
                source = part(book, "worksheets/sheet1")
                output = part(book, "worksheets/sheet2")
                cache = part(book, "pivotCache/pivotCacheDefinition1")
                records = part(book, "pivotCache/pivotCacheRecords1")
                table = part(book, "pivotTables/pivotTable1")
                self.assertEqual(source.find(_NS + "autoFilter").get("ref"), f"A1:{last}3")
                self.assertEqual(source.find(f".//{_NS}c[@r='C3']").get("t"), "inlineStr")
                self.assertEqual(source.find(f".//{_NS}c[@r='C3']//{_NS}t").text, "=1+1")
                self.assertIsNone(source.find(".//" + _NS + "f"))
                self.assertIsNone(output.find(".//" + _NS + "f"))
                self.assertEqual(cache.find(".//" + _NS + "worksheetSource").get("ref"), f"A1:{last}4")
                self.assertEqual(cache.get("recordCount"), "3")
                self.assertEqual(len(records), 3)
                fields = cache.find(_NS + "cacheFields")
                names = [field.get("name") for field in fields]
                expected = HEADERS[kind].copy()
                if kind == "paid":
                    expected.insert(3, "周报渠道")
                self.assertEqual(names, expected)
                self.assertEqual(int(table.find(_NS + "rowFields")[0].get("x")), group)
                metrics = table.find(_NS + "dataFields")
                self.assertEqual([int(f.get("fld")) for f in metrics], metric_fields)
                self.assertEqual([f.get("subtotal") for f in metrics], ["sum"] * 3)
                self.assertIn(b'hideValuesRow="1"', book.read("xl/pivotTables/pivotTable1.xml"))
                for index, record in enumerate(records):
                    decoded = [field[0][int(x.get("v"))] for field, x in zip(fields, record)]
                    self.assertEqual(len(decoded), len(expected))
                    if index == 2:
                        self.assertTrue(all(item.tag == _NS + "m" for item in decoded))
                        continue
                    self.assertEqual(decoded[0].get("v"), "2025-12-28T00:00:00")
                    self.assertEqual(decoded[group].get("v"),
                                     (["乙", "甲"] if kind == "uv" else ["朋友圈广告", None])[index])
                    self.assertEqual(decoded[metric_fields[0]].tag, _NS + "n")
                    self.assertEqual(Decimal(decoded[metric_fields[0]].get("v")),
                                     Decimal(["12.34", "0"][index]))
