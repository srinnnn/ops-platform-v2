import copy
import io
import json
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from wsgiref.util import setup_testing_defaults
from wsgiref.validate import validator

from p3.api import ANF_BRAND, BAPE_BRAND, HCO_BRAND, PRICE_APP, SORT_APP, create_application
from p3.auth import CoreEmployeeAuthorizer


PRICE = f"/api/p3/v1/brands/{BAPE_BRAND}/bape-price-previews"
SORT = f"/api/p3/v1/brands/{ANF_BRAND}/anf-hco-sort-previews"
PORTAL = "https://portal.example.test"
PRODUCT = "EXAMPLECODE01"
SKU_RED = PRODUCT + "RED"
SKU_BLUE = PRODUCT + "BLUE"
OBSERVED = "2026-11-24T12:00:00+08:00"


def price_request():
    price = {
        "product_code": PRODUCT, "product_id": "fixture-product", "sku_status": "启用中", "price_type": "标准价格",
        "tag_price": "20.00",
    }
    return {
        "mode": "DIRECT", "grain": "PLU",
        "targets": [{"source_row": 2, "code": PRODUCT, "target_price": "10.00"}],
        "snapshot": {"brand_id": BAPE_BRAND, "observed_at": OBSERVED, "prices": [
            {**price, "sku_code": SKU_RED, "sku_id": "fixture-red", "sale_price": "10.01"},
            {**price, "sku_code": SKU_BLUE, "sku_id": "fixture-blue", "sale_price": "10.00"},
        ]},
    }


def sort_request(brand=ANF_BRAND):
    return {"listing_date": "2026-11-24", "groups": [{
        "category": "女上",
        "snapshot": {"brand_id": brand, "observed_at": OBSERVED, "rule_code": "fixture-rule",
                     "published": True, "order": ["OLD2", "WHITE", "OLD1"]},
        "new_products": [
            {"code": "WHITE", "source_row": 2, "grade": "WHITE"},
            {"code": "MODEL2", "source_row": 9, "grade": "MODEL"},
            {"code": "SCENE", "source_row": 8, "grade": "SCENE_MODEL"},
            {"code": "MODEL1", "source_row": 3, "grade": "MODEL"},
        ],
    }]}


def invoke(app, path, body=None, *, method="POST", raw=None, **headers):
    payload = raw if raw is not None else json.dumps(body).encode()
    env = {
        "REQUEST_METHOD": method, "SCRIPT_NAME": "", "PATH_INFO": path, "QUERY_STRING": "",
        "CONTENT_TYPE": "application/json",
        "CONTENT_LENGTH": str(len(payload)), "wsgi.input": io.BytesIO(payload),
        "HTTP_COOKIE": "__Host-ops-core-session=fixture-session; __Host-ops-core-csrf=fixture-csrf; other=omitted",
        "HTTP_X_CSRF_TOKEN": "fixture-csrf", "HTTP_ORIGIN": PORTAL, **headers,
    }
    setup_testing_defaults(env)
    reply = {}

    def start(status, headers):
        reply.update(status=int(status[:3]), headers=dict(headers))

    result = validator(app)(env, start)
    try:
        reply["payload"] = json.loads(b"".join(result))
    finally:
        result.close()
    return reply["status"], reply["payload"], reply["headers"]


class CoreReply(io.BytesIO):
    status = 200

    def __init__(self, body):
        super().__init__(json.dumps(body).encode())


class PreviewTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.permissions = {
            (BAPE_BRAND, PRICE_APP, "P3", "view"),
            (ANF_BRAND, SORT_APP, "P3", "view"),
        }

        def core(request, timeout):
            parts = urlsplit(request.full_url)
            self.assertEqual((request.method, parts.netloc, parts.path, timeout),
                             ("GET", "core.example.test", "/api/core/v1/me/permissions", 5))
            self.assertEqual(request.get_header("Cookie"), "__Host-ops-core-session=fixture-session")
            self.assertIsNone(request.get_header("X-csrf-token"))
            query = parse_qs(parts.query)
            scope = tuple(query[name][0] for name in ("brand_id", "application_id", "module_id"))
            self.calls.append(scope)
            return CoreReply({"employee_id": "fixture-user", "brand_id": scope[0], "permissions": [
                {"module_id": module, "application_id": app, "action": action}
                for brand, app, module, action in self.permissions if brand == scope[0]
            ]})

        self.app = create_application(CoreEmployeeAuthorizer("https://core.example.test", PORTAL, open_request=core))

    def test_price_plu_exact_delta_and_repeat_without_writes(self):
        request = price_request()
        original = copy.deepcopy(request)
        with patch.object(socket.socket, "connect", side_effect=AssertionError("unexpected network call")):
            status, result, headers = invoke(self.app, PRICE, request)
            again_status, again, _ = invoke(self.app, PRICE, request)
        self.assertEqual((status, again_status), (200, 200))
        self.assertEqual(result, again)
        self.assertEqual(original, request)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(result["status"], "PREVIEW_READY")
        self.assertEqual(result["writes_performed"], 0)
        self.assertEqual(result["source"], "SUPPLIED_SNAPSHOT")
        self.assertEqual([(row["difference"], row["state"]) for row in result["rows"]],
                         [("-0.01", "CHANGE"), ("0.00", "UNCHANGED")])

    def test_promotion_requires_explicit_scope_and_time(self):
        request = price_request()
        request["mode"] = "PROMOTION"
        self.assertEqual(invoke(self.app, PRICE, request)[0], 422)
        request["promotion"] = {"name": "Fixture promo", "starts_at": "2026-11-25T12:00:00+08:00",
                                "ends_at": "2026-11-27T12:00:00+08:00", "audience": "ALL", "stores": "ALL"}
        status, result, _ = invoke(self.app, PRICE, request)
        self.assertEqual(status, 200)
        self.assertEqual(result["summary"]["changed_skus"], 2)
        request["promotion"]["stores"] = "SOME"
        self.assertEqual(invoke(self.app, PRICE, request)[1]["error"]["code"], "PROMOTION_SCOPE_UNSUPPORTED")
        request["promotion"]["stores"] = "ALL"
        request["promotion"]["ends_at"] = "2026-11-27T12:00:00Z"
        self.assertEqual(invoke(self.app, PRICE, request)[1]["error"]["code"], "BEIJING_TIME_REQUIRED")

    def test_price_never_treats_absent_or_subcent_values_as_zero(self):
        request = price_request()
        request["snapshot"]["prices"][0]["sale_price"] = None
        status, result, _ = invoke(self.app, PRICE, request)
        self.assertEqual(status, 200)
        self.assertEqual(result["status"], "NEEDS_INPUT")
        self.assertEqual(result["issues"], [{"source_row": 2, "code": SKU_RED, "reason": "BACKEND_PRICE_INVALID"}])
        self.assertEqual(len(result["rows"]), 1)
        for value in [None, "", 10.0, "10.001", "NaN", "1e2", "0"]:
            request["targets"][0]["target_price"] = value
            status, result, _ = invoke(self.app, PRICE, request)
            self.assertEqual((status, result["error"]["code"]), (422, "INVALID_PRICE"))

    def test_price_sku_scope_and_backend_duplicate_identity(self):
        request = price_request()
        request["grain"] = "SKU"
        request["targets"][0].update(code=SKU_RED, product_code=PRODUCT)
        status, result, _ = invoke(self.app, PRICE, request)
        self.assertEqual(status, 200)
        self.assertEqual([target["sku_code"] for target in result["rows"]], [SKU_RED])
        request["snapshot"]["prices"].append(request["snapshot"]["prices"][0].copy())
        status, result, _ = invoke(self.app, PRICE, request)
        self.assertEqual(status, 200)
        self.assertEqual(result["status"], "NEEDS_INPUT")
        self.assertEqual(result["rows"], [])
        self.assertEqual({issue["reason"] for issue in result["issues"]}, {"BACKEND_IDENTITY_CONFLICT"})

    def test_conflicting_duplicate_and_missing_targets_are_visible(self):
        request = price_request()
        request["targets"] += [{"source_row": 3, "code": PRODUCT, "target_price": "9.99"},
                               {"source_row": 4, "code": "OTHER00000001", "target_price": "20.00"}]
        status, result, _ = invoke(self.app, PRICE, request)
        self.assertEqual(status, 200)
        self.assertEqual(result["rows"], [])
        self.assertEqual([item["reason"] for item in result["issues"]],
                         ["TARGET_SKU_DUPLICATE", "TARGET_SKU_DUPLICATE", "NOT_FOUND"])

    def test_sort_proposed_order_is_stable_and_unpublished_rule_is_blocked(self):
        request = sort_request()
        status, result, _ = invoke(self.app, SORT, request)
        self.assertEqual(status, 200)
        self.assertEqual(result["groups"][0]["proposed_order"], ["SCENE", "MODEL1", "MODEL2", "WHITE", "OLD2", "OLD1"])
        self.assertEqual(result["groups"][0]["before_order"], ["OLD2", "WHITE", "OLD1"])
        self.assertEqual(result["application_id"], SORT_APP)
        request["groups"][0]["snapshot"]["published"] = False
        status, result, _ = invoke(self.app, SORT, request)
        self.assertEqual(status, 200)
        self.assertEqual(result["status"], "NEEDS_INPUT")
        self.assertEqual(result["issues"], [{"category": "女上", "reason": "RULE_NOT_PUBLISHED"}])
        self.assertIsNone(result["groups"][0]["proposed_order"])

    def test_sort_rejects_wrong_brand_ambiguous_grade_and_duplicate_current(self):
        self.assertEqual(invoke(self.app, SORT, sort_request(HCO_BRAND))[1]["error"]["code"], "SNAPSHOT_BRAND_MISMATCH")
        request = sort_request()
        request["groups"][0]["new_products"][0]["grade"] = "UNREVIEWED"
        self.assertEqual(invoke(self.app, SORT, request)[1]["error"]["code"], "IMAGE_GRADE_UNCONFIRMED")
        request["groups"][0]["snapshot"]["order"].append("OLD2")
        self.assertEqual(invoke(self.app, SORT, request)[1]["error"]["code"], "DUPLICATE_RULE_PRODUCT")

    def test_authorization_checks_brand_module_app_action_and_request_origin(self):
        hco_path = SORT.replace(ANF_BRAND, HCO_BRAND)
        request = sort_request(HCO_BRAND)
        self.permissions.add((HCO_BRAND, SORT_APP, "P4", "view"))
        self.permissions.add((HCO_BRAND, "other-app", "P3", "view"))
        self.permissions.add((HCO_BRAND, SORT_APP, "P3", "execute"))
        self.assertEqual(invoke(self.app, hco_path, request)[0], 403)
        self.permissions.add((HCO_BRAND, SORT_APP, "P3", "view"))
        self.assertEqual(invoke(self.app, hco_path, request)[0], 200)
        self.assertEqual(self.calls, [(HCO_BRAND, SORT_APP, "P3")] * 2)
        self.assertEqual(invoke(self.app, hco_path, request, HTTP_ORIGIN="https://other.example.test")[0], 403)
        self.assertEqual(invoke(self.app, hco_path, request, HTTP_COOKIE="", HTTP_X_SYNTHETIC_IDENTITY="admin")[0], 401)
        self.assertEqual(invoke(self.app, PRICE.replace(BAPE_BRAND, ANF_BRAND), price_request())[0], 404)
        self.assertEqual(invoke(self.app, PRICE + "/execute", price_request())[0], 404)
        self.assertEqual(invoke(self.app, PRICE, price_request(), method="PUT")[0], 405)
        self.assertEqual(len(self.calls), 2)

    def test_missing_authorizer_and_bad_json_fail_closed(self):
        self.assertEqual(invoke(create_application(), PRICE, price_request())[0], 503)
        self.assertEqual(invoke(self.app, PRICE, raw=b'{"mode":"DIRECT","mode":"PROMOTION"}')[0], 400)
        self.assertEqual(invoke(self.app, PRICE, raw=b'{"targets":NaN}')[0], 400)
        self.assertEqual(invoke(self.app, PRICE, raw=b"{}", CONTENT_LENGTH="2097153")[0], 413)
        self.assertEqual(invoke(self.app, PRICE, raw=b"{}", HTTP_CONTENT_ENCODING="gzip")[0], 415)

    def test_core_lookup_never_follows_redirects(self):
        paths = []

        class RedirectingCore(BaseHTTPRequestHandler):
            def do_GET(self):
                paths.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/other-handler")
                self.end_headers()

            def log_message(self, format, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), RedirectingCore) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                authorize = CoreEmployeeAuthorizer(f"http://127.0.0.1:{server.server_port}", PORTAL)
                status, response, _ = invoke(create_application(authorize), PRICE, price_request())
                self.assertEqual((status, response["error"]["code"]), (503, "CORE_UNAVAILABLE"))
                self.assertEqual(len(paths), 1)
                self.assertTrue(paths[0].startswith("/api/core/v1/me/permissions?"))
            finally:
                server.shutdown()
                worker.join()


if __name__ == "__main__":
    unittest.main()
