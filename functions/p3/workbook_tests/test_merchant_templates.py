"""Test the claimed import files against local merchant blanks, without a live shop."""

from base64 import b64decode, b64encode
from copy import deepcopy
from hashlib import sha256
from io import BytesIO
import os
from unittest import TestCase, skipUnless
from xml.etree import ElementTree
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook

from p3.api import BAPE_BRAND
from p3.coupon_tasks import CouponTasks
from p3.promotion_workbook import read_workbook
from p3.validation import PreviewError
from p3.workbook_tests.isolated_merchant import Merchant, _import_rows, load_merchant_templates
from p3.workbook_tests.test_coupon_tasks import Workspace
from p3.workbook_tests.test_isolated_promotions import _new_coupon
from p3.workbook_tests.test_promotion_workbook import _archive, _bytes, _mutate, sample
from p4.promotion_review import review_promotion


def _tasks(templates, workspace=None):
    return CouponTasks(workspace or Workspace(), "123", isolated=True, reviewer=review_promotion,
                       merchant_templates=templates)


class TemplateBoundaryTests(TestCase):
    def test_unreviewed_missing_or_unreadable_templates_never_enable_upload(self):
        for templates in ({}, {"COUPON": b""}, {"COUPON": b"PK", "SALE": b"PK"}):
            with self.subTest(keys=list(templates)), self.assertRaises(ValueError):
                _tasks(templates)

    def test_single_sheet_and_merchant_layouts_are_not_interchangeable(self):
        book = Workbook()
        sheet = book.active
        sheet.title = "商品SKU模板"
        sheet.append(["*商品编码\n（请使用文本格式）", "SKU编码"])
        sheet.append(["0001"])
        simple = _bytes(book)
        encoded = b64encode(simple).decode()
        self.assertEqual(_import_rows(encoded, "goods"), {"0001": [None]})
        with self.assertRaises(ValueError):
            _import_rows(encoded, "goods", {"COUPON": simple})
        extra = _mutate(simple, lambda b: b.create_sheet("导入说明"))
        with self.assertRaises(ValueError):
            _import_rows(b64encode(extra).decode(), "goods")
        with self.assertRaises(ValueError):
            _tasks({"COUPON": simple, "SALE": extra})


@skipUnless(os.getenv("BAPE_EMPTY_TEMPLATES"), "Set BAPE_EMPTY_TEMPLATES to the local approved blanks")
class MerchantTemplateTests(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.templates = load_merchant_templates()

    def test_swapped_or_modified_blanks_are_rejected_before_a_task_exists(self):
        with self.assertRaises(ValueError):
            _tasks({"COUPON": self.templates["SALE"], "SALE": self.templates["COUPON"]})
        for kind, raw in self.templates.items():
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                _tasks({**self.templates, kind: raw + b"changed"})
        with self.assertRaises(ValueError):
            CouponTasks(Workspace(), "123", merchant_templates=self.templates)

    def _open(self, kind):
        raw = sample("BAPE", BAPE_BRAND, kind)
        if kind == "COUPON":
            raw = _mutate(raw, _new_coupon)
        self.workspace = Workspace()
        self.tasks = _tasks(self.templates, self.workspace)
        self.kind = kind
        seed = read_workbook(raw, "BAPE", BAPE_BRAND, kind)
        self.shop = Merchant(seed, merchant_templates=self.templates)
        self.state = self._call("prepare", request_id="c" * 32, file_base64=b64encode(raw).decode())
        self._advance("collect")
        self.assertEqual(self.state["phase"], "preview")
        self.assertTrue(self.state["can_execute"])
        self.assertFalse(self.shop.completed)
        template = self.templates["SALE" if kind == "SALE" else "COUPON"]
        self.assertEqual(self.state["preview"]["template_sha256"], sha256(template).hexdigest())

    def _call(self, operation, **values):
        return self.tasks.handle(dict(operation=operation, kind=self.kind, **values), "owner")

    def _reference(self):
        return dict(task_id=self.state["task_id"], revision=self.state["revision"])

    def _confirm(self):
        self.state = self._call("confirm", **self._reference(), preview_sha256=self.state["preview"]["preview_sha256"])
        self.assertEqual(self.state["phase"], "running")

    def _advance(self, action, step=None, check_file=None):
        lease = self._call("claim", **self._reference())
        command = lease["command"]
        self.assertEqual((command["action"], command.get("step")), (action, step))
        if check_file:
            check_file(b64decode(command["data"]["file_base64"], validate=True))
        reply = self.shop.handle(command)
        self.assertEqual(reply["state"], "ready")
        self._call("report", task_id=self.state["task_id"], revision=lease["revision"],
                   ticket=lease["ticket"], observation=reply)
        self.state = self._call("task", task_id=self.state["task_id"])

    def _check_sheet(self, raw, family, expected):
        original = self.templates[family]
        target = "xl/worksheets/sheet2.xml"
        with ZipFile(BytesIO(original)) as before, ZipFile(BytesIO(raw)) as after:
            self.assertCountEqual(before.namelist(), after.namelist())
            for name in before.namelist():
                src, dst = before.read(name), after.read(name)
                if name == target:
                    # Preserve merges, validation rules, and print settings outside the data rows.
                    src, dst = (part.split(b"</sheetData>", 1)[1] for part in (src, dst))
                self.assertEqual(sha256(src).digest(), sha256(dst).digest(), name)
        book = load_workbook(BytesIO(raw), read_only=True, keep_links=False)
        try:
            sheet = book["商品SKU模板" if family == "COUPON" else "SPU批量编辑"]
            header = 1 if family == "COUPON" else 2
            self.assertEqual(sheet.max_row, header + len(expected))
            if family == "SALE":
                self.assertEqual((sheet["A1"].value, sheet["Q1"].value, sheet["Y1"].value),
                                 ("商品信息", "商品属性", "商品详情"))
                self.assertEqual((sheet["A2"].value, sheet["H2"].value, sheet["V2"].value),
                                 ("*商品编码", "销售价", "banner系列(多选)"))
            actual = []
            for row in sheet.iter_rows(min_row=header + 1):
                cells = {cell.column_letter: cell for cell in row if cell.value is not None}
                self.assertTrue(all(c.data_type == "s" and c.number_format == "@" for c in cells.values()))
                actual.append({k: c.value for k, c in cells.items()})
            self.assertEqual(actual, expected)
        finally:
            book.close()

    def test_new_coupon_and_replaced_ladder_include_unchanged_whole_products(self):
        for kind in ("COUPON", "LADDER"):
            with self.subTest(kind=kind):
                self._open(kind)
                if kind == "LADDER":
                    self.assertEqual(self.state["preview"]["delta"],
                                     dict(added=["0001"], unchanged=["0002"], removed=["0003"]))
                self._confirm()
                self._advance("apply", "coupon")
                self._advance("apply", "goods", lambda raw: self._check_sheet(
                    raw, "COUPON", [{"A": "0001"}, {"A": "0002"}]))
                self._advance("apply", "qr")
                self._advance("verify")
                self.assertEqual(self.shop.activity_id == "活动01", kind == "LADDER")
                self.assertEqual(self.shop.imports["goods"]["codes"], ["0001", "0002"])
                self.assertEqual(self.state["phase"], "passed")

    def test_sale_uploads_only_changed_products_in_separate_banner_and_price_columns(self):
        self._open("SALE")
        self._confirm()
        tags = "夏季活动,低至5折,5折男上装,SALE"
        self._advance("apply", "banners", lambda raw: self._check_sheet(
            raw, "SALE", [{"A": "0001", "V": "旧," + tags}, {"A": "0002", "V": tags}]))
        self._advance("apply", "prices", lambda raw: self._check_sheet(
            raw, "SALE", [{"A": "0001", "H": "99.00"}, {"A": "0003", "H": "99.00"}]))
        self._advance("apply", "navigation")
        self._advance("apply", "display")
        self._advance("verify")
        self.assertNotEqual(self.shop.imports["prices"]["batch_id"], self.shop.imports["banners"]["batch_id"])
        self.assertEqual(self.state["phase"], "passed")

    def test_losing_the_original_template_cannot_downgrade_a_confirmed_task(self):
        self._open("COUPON")
        original = self.tasks
        self.tasks = _tasks(None, self.workspace)
        reopened = self._call("task", task_id=self.state["task_id"])
        self.assertFalse(reopened["can_execute"])
        self.assertIn("恢复原模板", reopened["message"])
        self.assertEqual(reopened["steps"][0]["status"], "等待恢复原模板")
        with self.assertRaises(PreviewError):
            self._confirm()
        self.tasks = original
        self.assertTrue(self._call("task", task_id=self.state["task_id"])["can_execute"])
        self._confirm()
        self._advance("apply", "coupon")
        self.tasks = _tasks(None, self.workspace)
        with self.assertRaises(PreviewError):
            self._call("claim", **self._reference())
        self.assertEqual(self.shop.completed, ["coupon"])

    def test_restart_without_templates_can_reconcile_an_already_sent_import(self):
        self._open("LADDER")
        self._confirm()
        self._advance("apply", "coupon")
        lease = self._call("claim", **self._reference())
        order = lease["command"]
        self.assertEqual(order["step"], "goods")
        receipt = self.shop.handle(order)
        self.assertEqual(receipt["state"], "ready")
        # The browser sent the import but closed before returning its receipt.
        self.tasks = _tasks(None, self.workspace)
        self.state = self._call("task", task_id=self.state["task_id"])
        self.assertEqual(self.state["phase"], "uncertain")
        lookup = self._call("claim", **self._reference())
        command = lookup["command"]
        self.assertEqual(command["action"], "reconcile")
        self.assertEqual(command["key"], order["key"])
        result = self.shop.handle(command)
        self.assertEqual(result, receipt)
        self._call("report", task_id=self.state["task_id"], revision=lookup["revision"],
                   ticket=lookup["ticket"], observation=result)
        self.state = self._call("task", task_id=self.state["task_id"])
        self.assertEqual(self.state["phase"], "running")
        self.assertEqual(self.shop.completed, ["coupon", "goods"])
        with self.assertRaises(PreviewError):
            self._call("claim", **self._reference())

    def test_import_rejects_sku_or_unrelated_spu_fields(self):
        for kind, cell in (("COUPON", "B2"), ("SALE", "H3"), ("SALE", "Y3")):
            with self.subTest(kind=kind, cell=cell):
                self._open(kind)
                self._confirm()
                if kind == "COUPON":
                    self._advance("apply", "coupon")
                command = self._call("claim", **self._reference())["command"]
                raw = b64decode(command["data"]["file_base64"])

                def add_value(entries):
                    # Editing a merged SPU header in openpyxl also changes other fields.
                    # Insert just the extra text cell, preserving the approved group row.
                    path = "xl/worksheets/sheet2.xml"
                    sheet = ElementTree.fromstring(entries[path])
                    row = sheet.find(f".//{{*}}row[@r='{cell[1:]}']")
                    extra = deepcopy(row[0])
                    extra.set("r", cell)
                    extra.find(".//{*}t").text = "77.00"
                    row.insert(2 if cell == "Y3" else 1, extra)
                    entries[path] = ElementTree.tostring(sheet, encoding="utf-8")

                command["data"]["file_base64"] = b64encode(_archive(raw, add_value)).decode()
                self.assertEqual(self.shop.handle(command), {"state": "failed"})
                self.assertFalse(self.shop.imports)
