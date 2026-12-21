"""Synthetic workbooks. No access to a store or a real activity file."""

from io import BytesIO
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl import load_workbook

from p3.promotion_preview import promotion_preview
from p3.promotion_workbook import WorkbookError, input_template, read_workbook, result_workbook
from p3.validation import PreviewError


def _bytes(book):
    output = BytesIO()
    book.save(output)
    book.close()
    return output.getvalue()


def _set(book, **values):
    for key, field, _ in book["活动设置"].rows:
        if key.value in values:
            field.value = values.pop(key.value)
    if values:
        raise AssertionError(values)


def sample(brand, shop, kind):
    """One valid replacement or sale using the real downloadable template."""
    book = load_workbook(BytesIO(input_template(brand, shop, kind)))
    _set(book, 活动名称=f"{brand} 夏季活动（合成）", 资料核对时间="2026-04-15 10:00")
    if kind == "SALE":
        _set(book, 活动标签="夏季活动", 专区标签="SALE", 标签属性编号="123", 原导航数量="1")
        for i, name in enumerate(("夏季活动", "低至5折", "5折男上装", "SALE", "旧"), 1):
            book["标签对照"].append((name, str(i)))
        book["分区小类"].append(("低至5折", "男", "上装", "5折男上装"))
        book["新导航"].append(("低至5折", "低至5折", "低至5折", "微信图1", "是"))
        book["新导航"].append(("低至5折", "5折男上装", "男士 / 上装", "微信图2", "否"))
        book["原导航"].append(("低至5折", "低至5折", "旧标题", "微信图0", "是",
                                 "/pages/plp/plp?title=old&propIds=123-2"))
        same = "夏季活动,低至5折,5折男上装,SALE"
        for code, price, tags in (("0001", "199", "旧"), ("0002", "99", "【已核实无标签】"),
                                  ("0003", "159", same), ("0004", "99", same)):
            book["参活商品"].append((code, "低至5折", "男", "上装", "99.00", "销售中", price, tags))
    else:
        _set(book, 领取开始="2026-05-01 10:00", 领取截止="2026-05-02 09:59:59",
             付款开始="2026-05-03 10:00", 付款截止="2026-05-05 23:59:59", 发行量=100, 每人限领="2",
             活动操作="替换商品清单", 原活动编号="活动01", 原清单版本="V1", 原商品总数="2")
        if kind == "COUPON":
            _set(book, 使用渠道="小程序", 优惠方式="减元")
            book["档位"].append(("100", "20"))
        else:
            _set(book, 门槛单位="件数", 优惠方式="打折")
            book["档位"].append(("2", "9"))
            book["档位"].append(("3", "8.5"))
        book["原清单"].append(("0002",))
        book["原清单"].append(("0003",))
        book["参活商品"]["A3"] = "0001"
        book["参活商品"]["A6"] = "0002"
    return _bytes(book)


def _read(raw, kind="COUPON"):
    return read_workbook(raw, "BAPE", "test", kind)


def _preview(raw, kind="COUPON"):
    return promotion_preview(_read(raw, kind), brand="BAPE", shop="test")


def _mutate(raw, edit):
    book = load_workbook(BytesIO(raw))
    edit(book)
    return _bytes(book)


def _archive(raw, edit):
    with ZipFile(BytesIO(raw)) as archive:
        entries = {name: archive.read(name) for name in archive.namelist()}
    edit(entries)
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return output.getvalue()


class PromotionWorkbookTests(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.coupon = sample("BAPE", "test", "COUPON")
        cls.ladder = sample("BAPE", "test", "LADDER")
        cls.sale = sample("BAPE", "test", "SALE")

    def test_templates_and_results_never_spool_sheet_xml_to_disk(self):
        with patch("openpyxl.worksheet._writer.create_temporary_file", side_effect=AssertionError("disk")):
            for kind, raw in (("COUPON", self.coupon), ("LADDER", self.ladder), ("SALE", self.sale)):
                template = input_template("AAPE", "other-scope", kind)
                self.assertTrue(template.startswith(b"PK"))
                self.assertTrue(result_workbook(_preview(raw, kind)).startswith(b"PK"))

    def test_two_brands_three_kinds_and_no_formulas(self):
        for brand in ("AAPE", "BAPE"):
            for kind in ("COUPON", "LADDER", "SALE"):
                with self.subTest(brand=brand, kind=kind):
                    shop = "scope-" + brand
                    request = read_workbook(sample(brand, shop, kind), brand, shop, kind)
                    preview = promotion_preview(request, brand=brand, shop=shop)
                    self.assertEqual(preview["status"], "PREVIEW_READY")
                    self.assertEqual(preview["writes_performed"], 0)
                    self.assertEqual(preview["observed_at"], "2026-04-15T10:00:00+08:00")
                    book = load_workbook(BytesIO(result_workbook(preview)))
                    overview = dict(list(book["核对说明"].values)[1:])
                    self.assertIn("未提交店铺", overview["状态"])
                    self.assertEqual(overview["品牌"], brand)
                    self.assertEqual(overview["中台范围"], shop)
                    self.assertEqual(overview["预览标识"], preview["preview_sha256"])
                    self.assertTrue(all(cell.data_type != "f" and cell.hyperlink is None
                                        for sheet in book for row in sheet.rows for cell in row))
                    book.close()

    def test_coupon_rules_replacement_and_original_line_numbers(self):
        preview = _preview(self.coupon)
        self.assertEqual(preview["rules"]["claim"]["end"], "2026-05-02T09:59:59+08:00")
        self.assertEqual(preview["rules"]["use"]["start"], "2026-05-03T10:00:00+08:00")
        self.assertEqual(preview["rules"]["tiers"], [{"threshold": "100.00", "value": "20.00"}])
        book = load_workbook(BytesIO(result_workbook(preview)))
        self.assertEqual(list(book["参活商品"].values)[1:], [("3", "0001", "新增"), ("6", "0002", "保留")])
        self.assertEqual(list(book["移出商品"].values)[1:], [("3", "0003")])
        self.assertEqual(book["参活商品"]["B2"].number_format, "@")
        self.assertEqual(dict(book["核对说明"].values)["原清单版本"], "V1")
        book.close()
        ladder = _preview(self.ladder, "LADDER")
        self.assertEqual(ladder["rules"]["tiers"], [{"threshold": 2, "value": "9.00"},
                                                   {"threshold": 3, "value": "8.50"}])
        self.assertNotIn("channel", ladder["rules"])

    def test_bape_standard_coupon_workbooks_round_trip(self):
        cases = [
            ("小程序", "金额", "减元", "替换商品清单", [("300.00", "50.00")]),
            ("线下门店", "金额", "打折", "新建", [("500.00", "8.50")]),
            (None, "金额", "减元", "替换商品清单", [("300.00", "30.00"), ("600.00", "80.00"), ("900.00", "150.00")]),
            (None, "金额", "打折", "新建", [("500.00", "9.00"), ("800.00", "8.50")]),
            (None, "件数", "减元", "新建", [("2", "60.00")]),
            (None, "件数", "打折", "替换商品清单", [("2", "9.00"), ("3", "8.50")]),
        ]
        for channel, unit, benefit, operation, tiers in cases:
            with self.subTest(channel=channel, unit=unit, benefit=benefit, operation=operation):
                kind, raw = ("COUPON", self.coupon) if channel else ("LADDER", self.ladder)
                book = load_workbook(BytesIO(raw))
                _set(book, 门槛单位=unit, 优惠方式=benefit, 活动操作=operation)
                if channel:
                    _set(book, 使用渠道=channel)
                is_new = operation == "新建"
                if is_new:
                    _set(book, 原活动编号=None, 原清单版本=None, 原商品总数=None)
                    book["原清单"].delete_rows(2, 2)
                book["档位"].delete_rows(2, 2)
                for tier in tiers:
                    book["档位"].append(tier)

                review = load_workbook(BytesIO(result_workbook(_preview(_bytes(book), kind))))
                self.addCleanup(review.close)
                info = dict(review["核对说明"].values)
                self.assertEqual((info["门槛单位"], info["优惠方式"], info.get("使用渠道")),
                                 (unit, benefit, channel))
                headers = ("门槛（元）" if unit == "金额" else "门槛（件）",
                           "减免金额（元）" if benefit == "减元" else "折数")
                self.assertEqual(list(review["档位"].values), [headers, *tiers])
                self.assertEqual(list(review["参活商品"].values)[1:],
                                 [("3", "0001", "新增"), ("6", "0002", "新增" if is_new else "保留")])
                self.assertEqual(list(review["移出商品"].values)[1:], [] if is_new else [("3", "0003")])
                self.assertEqual((info["新增款数"], info["保留款数"], info["移出款数"]),
                                 ("2", "0", "0") if is_new else ("1", "1", "1"))
                self.assertEqual(info.get("原活动编号"), None if is_new else "活动01")
                self.assertEqual(info.get("原清单版本"), None if is_new else "V1")

    def test_sale_separate_changes_and_menu_versions(self):
        preview = _preview(self.sale, "SALE")
        book = load_workbook(BytesIO(result_workbook(preview)))
        self.assertEqual(book["参活商品"].max_row, 5)
        self.assertEqual(book["参活商品"]["C5"].value, "未变")
        self.assertEqual(book["参活商品"]["I3"].value, "【已核实无标签】")
        self.assertEqual(list(book["标签变更"].values)[1:],
                         [("2", "0001", "旧", "旧,夏季活动,低至5折,5折男上装,SALE"),
                          ("3", "0002", "【已核实无标签】", "夏季活动,低至5折,5折男上装,SALE")])
        self.assertEqual(list(book["售价变更"].values)[1:],
                         [("2", "0001", "199.00", "99.00"), ("4", "0003", "159.00", "99.00")])
        self.assertEqual(book["售价变更"]["D2"].number_format, "@")
        self.assertEqual(book["导航核对"]["E2"].value, "旧标题")
        self.assertEqual(book["导航核对"]["F3"].value, "微信图1")
        self.assertEqual(book["导航核对"]["G4"].value, "否")
        self.assertIn("propIds=123-3", book["导航核对"]["H4"].value)
        book.close()

    def test_headers_reordered_or_merchant_plu_caption(self):
        def edit(book):
            sheet = book["参活商品"]
            sheet["A1"], sheet["B1"] = "SKU编码", "*商品编码\n（请使用文本格式）"
            for n in (3, 6):
                sheet[f"B{n}"], sheet[f"A{n}"] = sheet[f"A{n}"].value, None
        self.assertEqual(_preview(_mutate(self.coupon, edit)), _preview(self.coupon))

    def test_missing_previous_cannot_fabricate_removals(self):
        def edit(book):
            _set(book, 原清单版本=None, 原商品总数=None)
            book["原清单"].delete_rows(2, 2)
        previous = _mutate(self.coupon, edit)
        preview = _preview(previous)
        self.assertEqual(preview["issues"][0]["reason"], "PREVIOUS_PRODUCTS_UNKNOWN")
        self.assertIsNone(preview["delta"])
        with self.assertRaises(WorkbookError):
            result_workbook(preview)
        new = _mutate(previous, lambda b: _set(b, 活动操作="新建", 原活动编号=None))
        self.assertEqual(_preview(new)["delta"]["added"], ["0001", "0002"])

    def test_reject_cross_scope_or_wrong_activity(self):
        for brand, shop, kind in [("AAPE", "test", "COUPON"), ("BAPE", "other", "COUPON"),
                                  ("BAPE", "test", "LADDER"), ("BAPE", "test", "SALE")]:
            with self.subTest(brand=brand, shop=shop, kind=kind), self.assertRaises(WorkbookError):
                read_workbook(self.coupon, brand, shop, kind)

    def test_blank_scope_and_unsupported_brands_are_not_templates(self):
        for brand, shop in (("OTHER", "test"), ("AAPE", ""), ("BAPE", " test")):
            with self.subTest(brand=brand, shop=shop), self.assertRaises(WorkbookError):
                input_template(brand, shop, "COUPON")

    def test_reject_incomplete_or_ambiguous_input(self):
        for key, value in (("A3", 1), ("A3", "0002"), ("A3", " 001"), ("A3", "=TODAY()"),
                           ("A3", "DELETE"), ("B3", "sku001"), ("A1", "SKU编码"),
                           ("C1", "排除"), ("C3", "另一个值")):
            with self.subTest(key=key, value=value), self.assertRaises(WorkbookError):
                _read(_mutate(self.coupon, lambda b: b["参活商品"].__setitem__(key, value)))
        for change in ({"原商品总数": 1}, {"原活动编号": None}, {"活动操作": "新建"}, {"发放方式": "公开"},
                       {"领取截止": "2026-02-30 10:00"}, {"商品范围": "单规格"}, {"发行量": 0}):
            with self.subTest(change=change), self.assertRaises(WorkbookError):
                _read(_mutate(self.coupon, lambda b: _set(b, **change)))

    def test_missing_snapshot_or_inconsistent_link_keeps_export_closed(self):
        for sheet, key, value, reason in [
            ("参活商品", "H2", None, "ORIGINAL_BANNERS_UNKNOWN"),
            ("参活商品", "F2", "仓库中", "PRODUCT_IN_WAREHOUSE"),
            ("参活商品", "E2", None, "INVALID_TARGET_PRICE"),
            ("原导航", "F2", "/pages/plp/plp?title=old&propIds=123-4", "NAVIGATION_LINK_MISMATCH"),
        ]:
            with self.subTest(reason=reason):
                preview = _preview(_mutate(self.sale, lambda b: b[sheet].__setitem__(key, value)), "SALE")
                self.assertIn(reason, [issue["reason"] for issue in preview["issues"]])
                with self.assertRaises(WorkbookError):
                    result_workbook(preview)

    def test_complete_list_limit_does_not_silently_truncate(self):
        def fill(book):
            sheet = book["参活商品"]
            sheet.delete_rows(2, 5)
            for i in range(1, 10_001):
                sheet.append((f"{i:013}",))
        full = _mutate(self.coupon, fill)
        review = load_workbook(BytesIO(result_workbook(_preview(full))), read_only=True)
        self.addCleanup(review.close)
        rows = list(review["参活商品"].values)[1:]
        self.assertEqual(len(rows), 10_000)
        self.assertEqual(rows[0], ("2", "0000000000001", "新增"))
        self.assertEqual(rows[-1], ("10001", "0000000010000", "新增"))
        with self.assertRaisesRegex(WorkbookError, "10000"):
            _read(_mutate(full, lambda book: book["参活商品"].append(("0000000010001",))))

    def test_corrupt_or_active_content_is_never_loaded(self):
        part = "xl/worksheets/sheet3.xml"
        for content in [
            b"not excel", self.coupon[:-30], self.coupon + b" " * 1_500_000,
            _archive(self.coupon, lambda z: z.update({"xl/vbaProject.bin": b"macro"})),
            _archive(self.coupon, lambda z: z.update({"xl/externalLinks/externalLink1.xml": b"<link/>"})),
            _archive(self.coupon, lambda z: z.update({part: b'<!DOCTYPE foo [<!ENTITY x "foo">]><x>&x;</x>'})),
            _archive(self.coupon, lambda z: z.update({part: b"x" * (16 * 1024**2 + 1)})),
            _archive(self.coupon, lambda z: z.update({part: z[part].replace(
                b't="inlineStr"><is><t>0001</t></is>', b't="s"><v>-1</v>')})),
            _archive(self.coupon, lambda z: z.update({part: z[part].replace(b'r="A6"', b'r="A3"')})),
            _mutate(self.coupon, lambda b: setattr(b["参活商品"].row_dimensions[3], "hidden", True)),
            _mutate(self.coupon, lambda b: setattr(b["参活商品"]["A3"], "hyperlink", "https://example.invalid/")),
            _mutate(self.coupon, lambda b: setattr(b["原清单"], "sheet_state", "hidden")),
            _mutate(self.coupon, lambda b: setattr(b["活动设置"].data_validations.dataValidation[0],
                                                  "formula1", "INDIRECT(A2)")),
        ]:
            with self.subTest(size=len(content)), self.assertRaises(WorkbookError):
                _read(content)

    def test_removed_rows_reference_original_sheet_even_with_blanks(self):
        raw = _mutate(self.coupon, lambda b: b["原清单"].insert_rows(3, 7))
        preview = _preview(raw)
        self.assertEqual(preview["removed_source_rows"], {"0003": 10})
        book = load_workbook(BytesIO(result_workbook(preview)))
        self.assertEqual(list(book["移出商品"].values)[1:], [("10", "0003")])
        book.close()

    def test_core_still_validates_tier_order(self):
        bad = _mutate(self.ladder, lambda b: b["档位"].__setitem__("A3", "1"))
        with self.assertRaisesRegex(PreviewError, "THRESHOLDS_NOT_INCREASING"):
            _preview(bad, "LADDER")
