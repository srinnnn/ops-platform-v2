import io
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from wsgiref.util import setup_testing_defaults
from wsgiref.validate import validator

from p3.api import PREVIEWS, create_application
from p3.auth import CoreEmployeeAuthorizer
from p3.validation import PreviewError


PORTAL = "https://portal.example.test"
STORE = "preview-store"
SECOND_STORE = "second-store"
THIRD_STORE = "third-store"
APP = "preview-fixture"
DRAFT_APP = "draft-fixture"
PREVIEW = f"/api/p3/v1/brands/{STORE}/sample"
DRAFT = f"/api/p3/v1/brands/{SECOND_STORE}/sample-draft"


def sample_request(**changes):
    return {"codes": ["0009", "0010", "XyZ", "xyZ"], **changes}


def sample_handler(request, brand):
    if not request.get("codes"):
        raise PreviewError("CODES_REQUIRED", "codes")
    return {"status": "PREVIEW_READY", "standard": {"brand_id": brand, "codes": request["codes"]}}


TEST_ROUTES = {
    "sample": ({STORE}, APP, sample_handler),
    "sample-draft": ({SECOND_STORE, THIRD_STORE}, DRAFT_APP, sample_handler),
}


class PublicPreviewTests(unittest.TestCase):
    def test_an_unregistered_route_never_reads_the_request_or_checks_grants(self):
        self.assertEqual(PREVIEWS, {})
        app = create_application(lambda *_: self.fail("unregistered scope reached Core"))
        stream = io.BytesIO(b"invalid")
        status, body, _ = invoke(app, PREVIEW, raw=b"invalid", **{"wsgi.input": stream})
        self.assertEqual(stream.tell(), 0)
        self.assertEqual((status, body), (404, {"error": {"code": "RESOURCE_NOT_FOUND"}}))
        status, body, _ = invoke(app, "/api/p3/v1/health", method="GET")
        self.assertEqual((status, body["authorization_configured"]), (200, True))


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
        self.enterContext(patch.dict(PREVIEWS, TEST_ROUTES))
        self.calls = []
        self.permissions = {
            (STORE, APP, "P3", "view"),
            (SECOND_STORE, DRAFT_APP, "P3", "view"),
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

    def test_read_only_preview_is_repeatable(self):
        status, first, headers = invoke(self.app, PREVIEW, sample_request())
        self.assertEqual((status, headers["Cache-Control"], first["writes_performed"]), (200, "no-store", 0))
        self.assertEqual(first["standard"], {"brand_id": STORE, "codes": sample_request()["codes"]})
        self.assertEqual(invoke(self.app, PREVIEW, sample_request())[1], first)
        self.assertEqual(self.calls, [(STORE, APP, "P3")] * 2)

    def test_authorization_checks_brand_module_app_action_and_request_origin(self):
        third_path = DRAFT.replace(SECOND_STORE, THIRD_STORE)
        request = sample_request()
        self.permissions.add((THIRD_STORE, DRAFT_APP, "P4", "view"))
        self.permissions.add((THIRD_STORE, "other-app", "P3", "view"))
        self.permissions.add((THIRD_STORE, DRAFT_APP, "P3", "execute"))
        self.assertEqual(invoke(self.app, third_path, request)[0], 403)
        self.permissions.add((THIRD_STORE, DRAFT_APP, "P3", "view"))
        self.assertEqual(invoke(self.app, third_path, request)[0], 200)
        self.assertEqual(self.calls, [(THIRD_STORE, DRAFT_APP, "P3")] * 2)
        self.assertEqual(invoke(self.app, third_path, request, HTTP_ORIGIN="https://other.example.test")[0], 403)
        self.assertEqual(invoke(self.app, third_path, request, HTTP_COOKIE="", HTTP_X_SYNTHETIC_IDENTITY="admin")[0], 401)
        self.assertEqual(invoke(self.app, PREVIEW.replace(STORE, SECOND_STORE), sample_request())[0], 404)
        self.assertEqual(invoke(self.app, PREVIEW + "/execute", sample_request())[0], 404)
        self.assertEqual(invoke(self.app, PREVIEW, sample_request(), method="PUT")[0], 405)
        self.assertEqual(len(self.calls), 2)

    def test_missing_authorizer_and_bad_json_fail_closed(self):
        self.assertEqual(invoke(create_application(), PREVIEW, sample_request())[0], 503)
        self.assertEqual(invoke(self.app, PREVIEW, raw=b'{"mode":"DIRECT","mode":"PROMOTION"}')[0], 400)
        self.assertEqual(invoke(self.app, PREVIEW, raw=b'{"targets":NaN}')[0], 400)
        self.assertEqual(invoke(self.app, PREVIEW, raw=b"{}", CONTENT_LENGTH="2097153")[0], 413)
        self.assertEqual(invoke(self.app, PREVIEW, raw=b"{}", HTTP_CONTENT_ENCODING="gzip")[0], 415)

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
                status, response, _ = invoke(create_application(authorize), PREVIEW, sample_request())
                self.assertEqual((status, response["error"]["code"]), (503, "CORE_UNAVAILABLE"))
                self.assertEqual(len(paths), 1)
                self.assertTrue(paths[0].startswith("/api/core/v1/me/permissions?"))
            finally:
                server.shutdown()
                worker.join()


if __name__ == "__main__":
    unittest.main()
