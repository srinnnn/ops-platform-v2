import io
import socket
import unittest
from base64 import b64decode, b64encode
from hashlib import sha256
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from openpyxl import load_workbook

from p3.api import BAPE_BRAND, PRICE_APP, create_application
from p3.promotion_workbook import result_workbook
from p3.auth import CoreEmployeeAuthorizer
from p3.tests.test_previews import CoreReply, PORTAL, invoke
from p3.workbook_tests.test_promotion_workbook import sample

AAPE = "synthetic-aape"
BAPE_APP = "p3-bape-promotion-config"
AAPE_APP = "p3-aape-promotion-config"
ROUTE = f"/api/p3/v1/brands/{BAPE_BRAND}/{BAPE_APP}"
TEMPLATE = {"kind": "COUPON", "operation": "template"}


class PromotionExchangeTests(unittest.TestCase):
    def setUp(self):
        self.employee = "fixture-user"
        self.actions = {"view", "execute", "file.upload", "file.download"}
        self.entry_override = {}
        self.calls = []
        self.app = create_application(CoreEmployeeAuthorizer(
            "https://core.example.test", PORTAL, open_request=self.core))
        network = patch.object(socket.socket, "connect", side_effect=AssertionError("unexpected outbound call"))
        network.start()
        self.addCleanup(network.stop)

    def core(self, request, timeout):
        url = urlsplit(request.full_url)
        self.assertEqual((request.method, url.netloc, timeout), ("GET", "core.example.test", 5))
        self.assertEqual(request.get_header("Cookie"), "__Host-ops-core-session=fixture-session")
        self.assertIsNone(request.get_header("X-csrf-token"))
        query = parse_qs(url.query)
        brand, app = query["brand_id"][0], query["application_id"][0]
        self.calls.append((url.path, brand, app))
        if url.path == "/api/core/v1/me/permissions":
            self.assertEqual(query["module_id"], ["P3"])
            return CoreReply({"employee_id": self.employee, "brand_id": brand, "permissions": [
                {"module_id": "P3", "application_id": app, "action": action} for action in self.actions
            ] + [{"module_id": "P3", "application_id": PRICE_APP, "action": action}
                 for action in ("view", "execute", "file.upload", "file.download")]})
        self.assertEqual(url.path, "/api/core/v1/me/workbench-task-entry")
        self.assertEqual(query, {"brand_id": [brand], "application_id": [app]})
        return CoreReply({"module_id": "P3", "brand_id": brand, "application_id": app,
                          "entry": "P3_PROMOTION_PREVIEW", "reason": "AVAILABLE", **self.entry_override})

    def test_authorize_before_body_and_require_matching_entry(self):
        self.assertEqual(invoke(create_application(), ROUTE, TEMPLATE)[0], 503)
        self.assertEqual(invoke(self.app, ROUTE, TEMPLATE, HTTP_COOKIE="")[0], 401)
        self.assertEqual(invoke(self.app, ROUTE, TEMPLATE, HTTP_ORIGIN="https://other.example.test")[0], 403)
        self.assertEqual(invoke(self.app, ROUTE, TEMPLATE, HTTP_X_CSRF_TOKEN="wrong")[0], 403)
        for brand, app in ((BAPE_BRAND, AAPE_APP), (AAPE, BAPE_APP), ("../", AAPE_APP)):
            self.assertEqual(invoke(self.app, f"/api/p3/v1/brands/{brand}/{app}", TEMPLATE)[0], 404)
        self.assertFalse(self.calls)
        for action in self.actions.copy():
            self.actions.remove(action)
            self.assertEqual(invoke(self.app, ROUTE, raw=b"not-json")[0], 403)
            self.actions.add(action)
        for field, value in (("application_id", AAPE_APP), ("brand_id", AAPE), ("module_id", "P4"),
                             ("entry", "ANF_HCO_REVIEW"), ("reason", "NOT_RELEASED")):
            self.entry_override = {field: value}
            self.assertEqual(invoke(self.app, ROUTE, raw=b"not-json")[0], 403)

    def test_both_brands_all_kinds_template_preview_export_and_reopen(self):
        for brand, shop, app in (("BAPE", BAPE_BRAND, BAPE_APP), ("AAPE", AAPE, AAPE_APP)):
            route = f"/api/p3/v1/brands/{shop}/{app}"
            for kind in ("COUPON", "LADDER", "SALE"):
                with self.subTest(brand=brand, kind=kind):
                    raw = sample(brand, shop, kind)
                    body = {"kind": kind, "operation": "preview", "file_base64": b64encode(raw).decode()}
                    status, result, headers = invoke(self.app, route, body)
                    self.assertEqual(status, 200, result.get("error"))
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    self.assertEqual(result["status"], "PREVIEW_READY", result["issues"])
                    self.assertEqual(result["file_sha256"], sha256(raw).hexdigest())
                    self.assertEqual(result["writes_performed"], 0)
                    self.assertEqual(result, invoke(self.app, route, body)[1])
                    for request in ({"kind": kind, "operation": "template"},
                                    {**body, "operation": "export", "preview_sha256": result["preview_sha256"]}):
                        status, file, _ = invoke(self.app, route, request)
                        self.assertEqual(status, 200, file.get("error"))
                        self.assertEqual((file["brand_id"], file["application_id"], file["kind"],
                                          file["writes_performed"]), (shop, app, kind, 0))
                        book = load_workbook(io.BytesIO(b64decode(file["file_base64"])))
                        self.assertTrue(book.sheetnames)
                        self.assertIn(brand, file["filename"])
                        if request["operation"] == "export":
                            self.assertIn("待核对", file["filename"])
                            cells = [cell for sheet in book for row in sheet.rows for cell in row]
                            self.assertFalse(any(cell.data_type == "f" for cell in cells))
                            self.assertIn(result["rows"][0]["plu"], [cell.value for cell in cells])
                        book.close()

    def test_export_rechecks_original_employee_scope_and_issues(self):
        raw = sample("BAPE", BAPE_BRAND, "COUPON")
        request = {**TEMPLATE, "operation": "preview", "file_base64": b64encode(raw).decode()}
        result = invoke(self.app, ROUTE, request)[1]
        export = {**request, "operation": "export", "preview_sha256": result["preview_sha256"]}
        self.assertEqual(invoke(self.app, ROUTE, {**export, "preview_sha256": "wrong"})[0], 409)
        self.employee = "other"
        self.assertEqual(invoke(self.app, ROUTE, export)[0], 409)
        self.employee = "fixture-user"
        self.actions.remove("file.download")
        self.assertEqual(invoke(self.app, ROUTE, export)[0], 403)
        self.actions.add("file.download")
        self.assertEqual(invoke(self.app, f"/api/p3/v1/brands/{AAPE}/{AAPE_APP}", export)[0], 422)
        self.assertEqual(invoke(self.app, ROUTE, {**export, "kind": "SALE"})[0], 422)
        book = load_workbook(io.BytesIO(raw))
        buf = io.BytesIO()
        book.properties.description = "new source version"
        book.save(buf)
        book.close()
        changed = {**export, "file_base64": b64encode(buf.getvalue()).decode()}
        self.assertEqual(invoke(self.app, ROUTE, changed)[0], 409)
        book = load_workbook(io.BytesIO(raw))
        for key, value, _ in book["活动设置"].rows:
            if key.value in ("原清单版本", "原商品总数"):
                value.value = None
        book["原清单"].delete_rows(2, 2)
        buf = io.BytesIO()
        book.save(buf)
        book.close()
        missing = {**request, "file_base64": b64encode(buf.getvalue()).decode()}
        pending = invoke(self.app, ROUTE, missing)[1]
        self.assertEqual(pending["status"], "NEEDS_INPUT")
        self.assertEqual(pending["issues"][0]["reason"], "PREVIOUS_PRODUCTS_UNKNOWN")
        blocked = invoke(self.app, ROUTE, {**missing, "operation": "export",
                                           "preview_sha256": pending["preview_sha256"]})
        self.assertEqual(blocked[1]["error"]["code"], "PREVIEW_BLOCKED")
        self.assertNotIn("file_base64", blocked[1])

    def test_access_lost_while_building_workbook_suppresses_file(self):
        raw = sample("BAPE", BAPE_BRAND, "SALE")
        request = {"operation": "preview", "kind": "SALE", "file_base64": b64encode(raw).decode()}
        preview = invoke(self.app, ROUTE, request)[1]
        export = {**request, "operation": "export", "preview_sha256": preview["preview_sha256"]}
        for change in ("expiry", "switch", "disable"):
            with self.subTest(change=change):
                self.actions.add("file.download")
                self.employee = "fixture-user"
                self.entry_override = {}

                def build_then_change(result):
                    content = result_workbook(result)
                    if change == "expiry":
                        self.actions.remove("file.download")
                    elif change == "switch":
                        self.employee = "other-user"
                    else:
                        self.entry_override = {"entry": "", "reason": "NOT_RELEASED"}
                    return content

                with patch("p3.promotion_workbook.result_workbook", side_effect=build_then_change) as build:
                    status, response, _ = invoke(self.app, ROUTE, export)
                build.assert_called_once()
                self.assertNotIn("file_base64", response.keys())
                self.assertEqual(status, 403)

    def test_never_accept_identity_or_merchant_action_from_request(self):
        for body in (None, [], {**TEMPLATE, "shop": AAPE}, {**TEMPLATE, "employee": "user"},
                     {**TEMPLATE, "kind": []}, {**TEMPLATE, "operation": "publish"},
                     {**TEMPLATE, "operation": []}, {**TEMPLATE, "operation": "export"},
                     {**TEMPLATE, "operation": "preview", "file_base64": "invalid!"},
                     {**TEMPLATE, "operation": "preview", "file_base64": "YWJj"}):
            status, response, _ = invoke(self.app, ROUTE, body)
            self.assertEqual(status, 422)
            self.assertNotIn("file_base64", response)
        oversized = {**TEMPLATE, "operation": "preview", "file_base64": b64encode(bytes(1500001)).decode()}
        self.assertEqual(invoke(self.app, ROUTE, oversized)[0], 413)
