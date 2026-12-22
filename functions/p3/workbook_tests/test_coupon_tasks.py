"""Synthetic BAPE collection, including interrupted reads and attempts to reuse another report."""

from base64 import b64decode, b64encode
from copy import deepcopy
from io import BytesIO
import unittest
from unittest.mock import patch

from openpyxl import load_workbook

from p3.api import BAPE_BRAND, create_application
from p3.coupon_tasks import CouponTasks
from p3.tests.test_previews import invoke
from p3.workbook_tests.test_promotion_workbook import _mutate, _set, sample
from p3.workbook_tests.test_promotion_workspace import ROUTE
from platform_task_workspace import TaskWorkspaceClient, WorkspaceError


class Workspace:
    def __init__(self):
        self.rows = {}

    def create(self, task, employee, key, digest, payload, summary):
        row = self.rows.setdefault(task, dict(task_id=task, employee_id=employee, revision=1, idempotency_key=key,
                                              request_sha256=digest, payload=payload, summary=summary))
        if row["request_sha256"] != digest:
            raise WorkspaceError(409, "CONFLICT")
        return deepcopy(row)

    def get(self, task):
        if task not in self.rows:
            raise WorkspaceError(404, "TASK_NOT_FOUND")
        return deepcopy(self.rows[task])

    def list(self, employee, cursor="0"):
        return {"items": [deepcopy(row) for row in self.rows.values() if row["employee_id"] == employee]}

    def replace(self, task, revision, payload, summary):
        row = self.rows[task]
        if row["revision"] != revision:
            raise WorkspaceError(409, "CONFLICT")
        row.update(payload=payload, summary=summary, revision=revision + 1)
        return deepcopy(row)


class CouponTaskTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = sample("BAPE", BAPE_BRAND, "COUPON")

    def setUp(self):
        self.db = Workspace()
        self.employee = "owner"
        self.auth = lambda *_: self.employee
        self.auth.coupon_tasks = CouponTasks(self.db, "123")
        self.app = create_application(self.auth)

    def call(self, operation, expected=200, **values):
        if operation == "observe":
            return self.observe(expected, **values)
        status, data, _ = invoke(self.app, ROUTE, {"operation": operation, "kind": "COUPON", **values})
        self.assertEqual(status, expected, data.get("error"))
        if expected == 200:
            if operation != "claim":
                self.assertEqual(data["writes_performed"], 0)
        else:
            self.assertNotIn("file_base64", data)
        return data

    def observe(self, expected, task_id, revision, observation):
        saved = self.db.rows[task_id]
        if self.employee != saved["employee_id"] or revision != saved["revision"]:
            return self.call("claim", expected, task_id=task_id, revision=revision)
        command = self.call("claim", task_id=task_id, revision=revision)
        self.assertEqual(command["command"]["action"], "collect")
        self.assertEqual(command["command"]["environment"], "readonly")
        self.call("report", expected, task_id=task_id, revision=command["revision"],
                  ticket=command["ticket"], observation=observation)
        return self.call("task", task_id=task_id)

    def prepare(self, raw=None, expected=200):
        return self.call("prepare", expected, request_id="b" * 32,
                         file_base64=b64encode(raw or self.raw).decode())

    def report(self, batch):
        return dict(task_id=batch["task_id"], revision=batch["revision"], observation={
            "state": "ready", "store_id": "123",
            "items": [dict(code=code, sale=1, warehouse=0) for code in batch["codes"]]})

    def test_resume_idempotency_and_reopen(self):
        def edit(book):
            _set(book, 资料核对时间=None)
            for i in range(4, 14):
                book["参活商品"].append((f"{i:04}",))
        raw = _mutate(self.raw, edit)
        start = self.prepare(raw)
        self.assertEqual(start["codes"], ["0001", "0002"] + [f"{i:04}" for i in range(4, 12)])
        self.assertEqual(start["checked"], 0)
        self.assertEqual(start, self.prepare(raw))
        self.prepare(expected=409)
        task = start["task_id"]
        self.call("task_export", 422, task_id=task, preview_sha256="0" * 64)
        part = self.call("observe", **self.report(start))
        self.assertEqual((part["checked"], part["codes"]), (10, ["0012", "0013"]))
        self.call("observe", 409, **self.report(start))
        self.assertEqual(self.call("task", task_id=task), part)
        done = self.call("observe", **self.report(part))
        self.assertEqual((done["checked"], done["status"], done["codes"]), (12, "PREVIEW_READY", []))
        self.assertEqual(done, self.prepare(raw))
        self.assertEqual(len(self.db.rows), 1)
        result = done["preview"]
        self.assertEqual(result["source"], "BROWSER_REPORT")
        self.assertEqual(result["delta"]["removed"], ["0003"])
        self.call("task_export", 409, task_id=task, preview_sha256="0" * 64)
        file = self.call("task_export", task_id=task, preview_sha256=result["preview_sha256"])
        wb = load_workbook(BytesIO(b64decode(file["file_base64"])))
        self.addCleanup(wb.close)
        self.assertEqual(len(list(wb["参活商品"].values)), 13)
        self.assertIn("浏览器回传", dict(wb["核对说明"].values)["商品来源"])
        self.assertEqual(wb["参活商品"]["B2"].value, "0001")
        self.assertEqual(wb["参活商品"]["B13"].value, "0013")

    def test_no_store_or_employee_switch_and_no_partial_report(self):
        start = self.prepare()
        self.employee = "other"
        self.call("task", 404, task_id=start["task_id"])
        self.call("observe", 404, **self.report(start))
        self.employee = "owner"
        for key, wrong, status in (("store_id", "456", 422), ("state", "bad", 422), ("items", [], 409)):
            values = self.report(start)
            values["observation"][key] = wrong
            start = self.call("observe", status, **values)
        for key, value in (("code", "1"), ("code", "0002"), ("sale", True), ("warehouse", -1)):
            values = self.report(start)
            values["observation"]["items"][0][key] = value
            start = self.call("observe", 409, **values)
        self.assertEqual(start["checked"], 0)
        self.assertEqual(start, self.call("task", task_id=start["task_id"]))
        self.auth.coupon_tasks = CouponTasks(self.db, "456")
        self.call("task", 404, task_id=start["task_id"])

    def test_unavailable_or_ambiguous_items_never_export(self):
        for sale, stock, issue in ((0, 0, "PRODUCT_MISSING"), (0, 1, "PRODUCT_IN_WAREHOUSE"),
                                   (1, 1, "PRODUCT_AMBIGUOUS"), (2, 0, "PRODUCT_AMBIGUOUS")):
            with self.subTest(issue=issue):
                self.db.rows.clear()
                start = self.prepare()
                values = self.report(start)
                values["observation"]["items"][0].update(sale=sale, warehouse=stock)
                p = self.call("observe", **values)["preview"]
                self.assertEqual(p["status"], "NEEDS_INPUT")
                self.assertEqual(p["issues"], [dict(reason=issue, plu="0001", source_row=3)])
                self.call("task_export", 422, task_id=start["task_id"], preview_sha256=p["preview_sha256"])

    def test_only_scoped_ordinary_tasks_and_known_baseline(self):
        def missing(book):
            _set(book, 原清单版本=None, 原商品总数=None)
            book["原清单"].delete_rows(2, 2)
        self.prepare(_mutate(self.raw, missing), 422)
        self.prepare(sample("BAPE", BAPE_BRAND, "LADDER"), 422)
        self.call("prepare", 422, request_id="a" * 32, file_base64="AA==", store_id="123")
        self.assertFalse(self.db.rows)
        with self.assertRaises(ValueError):
            TaskWorkspaceClient(None, "P3", "p3-aape-promotion-config", BAPE_BRAND, lambda: "")
        self.auth.coupon_tasks = None
        self.prepare(expected=503)

    def test_readonly_confirmation_unsupported_and_history_scoped(self):
        start = self.prepare()
        end = self.call("observe", **self.report(start))
        self.assertFalse(end["can_execute"])
        self.call("confirm", 403, task_id=end["task_id"], revision=end["revision"],
                  preview_sha256=end["preview"]["preview_sha256"])
        self.assertEqual(self.call("history")["items"][0]["task_id"], end["task_id"])
        self.employee = "other"
        self.assertEqual(self.call("history")["items"], [])

    def test_lost_permission_during_read_does_not_return_codes(self):
        task_id = self.prepare()["task_id"]
        read = self.db.get

        def lose_owner(key):
            self.employee = "other"
            return read(key)
        with patch.object(self.db, "get", side_effect=lose_owner):
            self.assertNotIn("codes", self.call("task", 403, task_id=task_id))


    def test_history_includes_unfinished_tasks_beyond_the_first_page(self):
        self.prepare()
        task = next(iter(self.db.rows.values()))
        with patch.object(self.db, "list", side_effect=[
                {"items": [], "next_cursor": "51"}, {"items": [task], "next_cursor": None}]):
            self.assertEqual(self.call("history")["items"][0]["task_id"], task["task_id"])
        with patch.object(self.db, "list", return_value={"items": [], "next_cursor": "51"}):
            self.call("history", 409)

    def test_empty_old_navigation_is_not_proof_of_an_empty_shop(self):
        def omit(book):
            _set(book, 原导航数量=None)
            book["原导航"].delete_rows(2, 1)
        raw = _mutate(sample("BAPE", BAPE_BRAND, "SALE"), omit)
        self.call("prepare", 422, kind="SALE", request_id="a"*32, file_base64=b64encode(raw).decode())
        self.assertFalse(self.db.rows)
