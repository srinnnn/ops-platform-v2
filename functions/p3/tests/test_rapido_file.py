"""In-memory worksheet fixtures for the RAPIDO standard importer."""

import io
import unittest
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from p3.rapido_file import StandardFileError, read_standard_file

SCOPE = {"name": "合成场次", "rule_id": "77", "kind": "QUANTITY_DISCOUNT",
         "starts_at": "2030-01-01 00:00:00", "ends_at": "2030-02-01 00:00:00"}
BASE = {"A1": "P3 复查标准", "B4": "合成场次", "B5": "77", "B6": "RAPIDO + BEANPOLE",
        "B7": "满件折", "B8": "2030-01-01 00:00:01", "B9": "2030-01-31 23:59:59",
        "B10": "指定货号", "B11": "有排除", "B14": "门槛件数", "C14": "优惠折数",
        "B15": 2, "C15": 8.5, "B16": "3", "C16": "7.90"}
HEADERS = {"B4": "参加货号", "C4": "排除货号"}
GOODS = {"B5": "TEST-A", "B6": "0012", "C5": "OUT-1"}
_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def sheet(values):
    rows = {}
    for coord, value in values.items():
        if value is None:
            continue
        kind = "str" if isinstance(value, str) else "n"
        cell = f'<c r="{coord}" t="{kind}"><v>{escape(str(value))}</v></c>'
        rows.setdefault(int(coord[1:]), []).append(cell)
    content = "".join(f'<row r="{n}">{"".join(cells)}</row>' for n, cells in sorted(rows.items()))
    return f'<worksheet xmlns="{_NS}"><dimension ref="A1:B1"/><sheetData>{content}</sheetData></worksheet>'


def packet(settings=None, goods=None, *, edit=None, extras=None):
    data = {
        "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                               '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-'
                               'officedocument.spreadsheetml.sheet.main+xml"/></Types>',
        "xl/workbook.xml": f'<workbook xmlns="{_NS}" xmlns:r="{_REL}"><sheets>'
                           '<sheet name="活动标准" sheetId="1" r:id="s1"/>'
                           '<sheet name="商品清单" sheetId="2" r:id="s2"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                                      + "".join(f'<Relationship Id="s{i}" Type="{_REL}/worksheet" '
                                                f'Target="worksheets/sheet{i}.xml"/>' for i in (1, 2))
                                      + '</Relationships>',
        "xl/worksheets/sheet1.xml": sheet({**BASE, **(settings or {})}),
        "xl/worksheets/sheet2.xml": sheet({**HEADERS, **(GOODS if goods is None else goods)}),
    }
    if edit:
        key, old, new = edit
        assert old in data[key]
        data[key] = data[key].replace(old, new, 1)
    out = io.BytesIO()
    with ZipFile(out, "w", ZIP_DEFLATED) as archive:
        for name, text in {**data, **(extras or {})}.items():
            archive.writestr(name, text)
    return out.getvalue()


class StandardFileTests(unittest.TestCase):
    def rejected(self, raw, message=".", **kwargs):
        with self.assertRaisesRegex(StandardFileError, message) as failure:
            read_standard_file(raw, SCOPE, sample=kwargs.get("sample", False))
        self.assertNotIn("PRIVATE", str(failure.exception))

    def test_real_format_never_approves_or_uses_the_actual_window(self):
        result = read_standard_file(packet(), SCOPE, sample=False)
        self.assertEqual(result["exclusion"], "LIST")
        self.assertEqual(result["excluded_codes"], ["OUT-1"])
        s = result["standard"]
        self.assertEqual(s["state"], "DRAFT")
        self.assertEqual(s["starts_at"], "2030-01-01T00:00:01+08:00")
        self.assertEqual(s["ends_at"], "2030-01-31T23:59:59+08:00")
        self.assertEqual(s["codes"], ["0012", "TEST-A"])
        self.assertEqual(s["tiers"], [{"threshold": "2", "value": "8.5"}, {"threshold": "3", "value": "7.9"}])

    def test_sample_requires_explicit_isolation(self):
        demo = packet({"A1": "仅供模拟"})
        self.rejected(demo, "A1")
        self.rejected(packet(), "A1", sample=True)
        self.rejected(packet(), sample=1)
        self.assertEqual(read_standard_file(demo, SCOPE, sample=True)["standard"]["state"], "DRAFT")

    def test_excel_datetime_preserves_seconds(self):
        raw = packet(edit=("xl/worksheets/sheet1.xml", 'r="B8" t="str"><v>2030-01-01 ',
                           'r="B8" t="d"><v>2030-01-01T'))
        result = read_standard_file(raw, SCOPE, sample=False)
        self.assertEqual(result["standard"]["starts_at"], "2030-01-01T00:00:01+08:00")

    def test_all_goods_and_unverified_exclusion_are_distinct(self):
        for label, value in [("未确认", "UNKNOWN"), ("无排除", "NONE")]:
            raw = packet({"B10": "全部商品", "B11": label}, {})
            result = read_standard_file(raw, SCOPE, sample=False)
            self.assertEqual((result["standard"]["codes"], result["excluded_codes"], result["exclusion"]), ([], [], value))
        raw = packet({"B10": "全部商品"}, {"C5": "0007"})
        self.assertEqual(read_standard_file(raw, SCOPE, sample=False)["excluded_codes"], ["0007"])

    def test_amount_and_precision(self):
        scope = dict(SCOPE, kind="AMOUNT_OFF")
        updates = {"B7": "满减", "B14": "门槛金额", "C14": "减免金额",
                   "B15": 10.01, "C15": "0.01", "B16": 20, "C16": 10}
        result = read_standard_file(packet(updates), scope, sample=False)
        self.assertEqual(result["standard"]["tiers"][1], {"threshold": "20.00", "value": "10.00"})
        for value in ("1.001", 21):
            with self.assertRaisesRegex(StandardFileError, "C16"):
                read_standard_file(packet({**updates, "C16": value}), scope, sample=False)

    def test_wrong_identity_dates_and_tiers(self):
        for addr, value in [("B4", "PRIVATE"), ("B5", "78"), ("B5", 77), ("B6", "RAPIDO"), ("B7", "满减"),
                            ("B8", "2030-02-29 01:00:00"), ("B9", "2029-01-01 00:00:01"), ("B8", None),
                            ("B10", ""), ("B11", None), ("B15", 1.01), ("B16", 2), ("C16", None), ("C16", 10.01)]:
            with self.subTest(address=addr):
                self.rejected(packet({addr: value}), addr)
        self.rejected(packet({"B15": None, "C15": None}), "B15")
        self.rejected(packet({"B14": "优惠折数", "C14": "门槛件数"}), "B14")
        self.rejected(packet(goods={**GOODS, "B4": "排除货号", "C4": "参加货号"}), "B4")
        self.rejected(packet({"B115": 100, "C115": 3}), "114")
        self.rejected(packet({"B10": "全部商品"}), "B10")
        self.rejected(packet({"B11": "未确认"}), "B11")

    def test_missing_duplicate_overlapping_or_numeric_codes(self):
        for addr, value in [("B5", None), ("B5", 12), ("B6", "TEST-A"), ("C5", "0012"),
                            ("C5", "PRIVATE X"), ("C5", "=PRIVATE"), ("B5", " PRIVATE"), ("C6", "OUT-1")]:
            with self.subTest(address=addr):
                self.rejected(packet(goods={**GOODS, addr: value}), addr)
        self.rejected(packet(goods={"C5": "PRIVATE"}), "B10")
        self.rejected(packet(goods={"B5": "PRIVATE"}), "B11")
        self.rejected(packet(goods={**GOODS, "B50005": "PRIVATE"}), "50004")

    def test_wrong_columns_overwritten_instructions_and_shifted_rows_are_not_discarded(self):
        for addr in ("D5", "D6", "Z5", "A7", "E5", "E11", "A4", "B3", "C3", "Z7"):
            with self.subTest(goods=addr):
                self.rejected(packet(goods={**GOODS, addr: "PRIVATE"}), "商品清单 " + addr)
        for addr in ("D15", "A16", "E15", "E16", "Z15", "B13", "C13", "C8", "B12", "A7", "E9"):
            with self.subTest(activity=addr):
                self.rejected(packet({addr: 5}), "活动标准 " + addr)
        self.rejected(packet(edit=("xl/worksheets/sheet2.xml", 'r="B5"', 'r="B6"')), "第 5 行")
        self.rejected(packet(edit=("xl/worksheets/sheet1.xml", 'r="C15"', 'r="C16"')), "第 15 行")

    def test_template_labels_do_not_count_as_business_fields_or_allow_sample_relabeling(self):
        labels = {"A3": "核对项目", "A7": "优惠方式", "B2": "合成场次复查", "A13": "满件折档位",
                  "E15": "门槛填正整数，按件数从小到大排列，不可重复。"}
        annotations = {"B2": "两品牌活动货号", "E5": "RAPIDO 和 BEANPOLE 共用本表。"}
        raw = packet(labels, {**GOODS, **annotations})
        self.assertEqual(read_standard_file(raw, SCOPE, sample=False), read_standard_file(packet(), SCOPE, sample=False))
        self.rejected(packet({"E2": "仅供模拟，请勿用于实店复查。"}), "E2")

    def test_malformed_input_stale_dimension_formula_and_external_content(self):
        settings = "xl/worksheets/sheet1.xml"
        for edit in [(settings, '<row r="4">', '<row r="4" hidden="1">'),
                     (settings, '<row r="5">', '<row r="5"><c r="B5"><v>77</v></c>'),
                     (settings, '<v>8.5</v>', '<f>1+1</f><v>8.5</v>'),
                     (settings, '<v>8.5</v>', '<v>8.50000000000000001</v>'),
                     (settings, '</worksheet>', '<mergeCells><mergeCell ref="B8:B9"/></mergeCells></worksheet>'),
                     ("xl/workbook.xml", 'sheetId="1"', 'state="hidden" sheetId="1"'),
                     ("xl/workbook.xml", 'r:id="s1"', 'r:id="s2"'),
                     ("xl/workbook.xml", "商品清单", "PRIVATE"),
                     ("xl/_rels/workbook.xml.rels", 'Id="s1"', 'Id="s1" TargetMode="External"')]:
            with self.subTest(change=edit[2]):
                self.rejected(packet(edit=edit))
        for raw in (b"PRIVATE", bytes(2 * 1024 * 1024 + 1), packet(extras={"xl/vbaProject.bin": "PRIVATE"}),
                    packet(extras={"xl/externalLinks/externalLink1.xml": "<externalLink/>"}),
                    packet(extras={"xl/workSheets/SHEET1.xml": "duplicate"})):
            self.rejected(raw)

    def test_large_selection_consumes_the_last_row_despite_stale_dimension(self):
        items = {"B" + str(i+5): str(i).zfill(6) for i in range(20000)}
        raw = packet({"B11": "无排除"}, items)
        result = read_standard_file(raw, SCOPE, sample=False)["standard"]
        self.assertEqual(len(result["codes"]), 20000)
        self.assertEqual(result["codes"][-1], "019999")
