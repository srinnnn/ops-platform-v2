"""Synthetic loopback P3 proof using the real shared Functions listener and Core authorizer."""

import asyncio
import json
from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
import uvicorn
from starlette.responses import JSONResponse
from fastapi.testclient import TestClient

from functions_listener import compose_listener, main as run_functions
from p3.api import BAPE_BRAND, MAX_REQUEST_BYTES, PREVIEWS, PRICE_APP
from p3.asgi import create_asgi_application
from p3.tests.test_previews import PRICE, price_request
from p3.tests.test_rapido_preview import APP as RAPIDO_APP, BRAND as RAPIDO_BRAND, PATH as RAPIDO, digest, promotion
from p4.cli import enable_container_health
from p4.platform import create_app
from p4.sit_container import SharedApplications


ORIGIN = "https://portal.example.invalid"
SESSION = "__Host-ops-core-session=local-fixture-session"
CSRF = "__Host-ops-core-csrf=local-fixture-csrf"
AUTH_HEADERS = {
    "Cookie": f"{SESSION}; {CSRF}; omitted=local-fixture-extra",
    "Origin": ORIGIN,
    "X-CSRF-Token": "local-fixture-csrf",
}


class CoreFixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        request = (url.path, query, self.headers.get("Cookie"), self.headers.get("X-CSRF-Token"))
        self.server.requests.append(request)
        body = json.dumps({
            "employee_id": "local-fixture-employee",
            "brand_id": self.server.brand,
            "permissions": [{"module_id": self.server.module, "application_id": self.server.app, "action": "view"}],
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def start_core(resources, brand, app, module):
    core = resources.enter_context(HTTPServer(("127.0.0.1", 0), CoreFixture))
    core.brand, core.app, core.module = brand, app, module
    core.requests = []
    thread = Thread(target=core.serve_forever, daemon=True)
    thread.start()
    resources.callback(lambda: (core.shutdown(), thread.join(5)))
    return core


def test_preview_requires_a_p3_grant_through_the_shared_listener(monkeypatch):
    with ExitStack() as resources:
        state = Path(resources.enter_context(TemporaryDirectory(prefix="p3-p4-")))
        core = start_core(resources, BAPE_BRAND, PRICE_APP, "P1")

        p4 = create_app("http://127.0.0.1:9", state, {})
        enable_container_health(p4)
        resources.callback(p4.state.store.db.close)
        monkeypatch.setenv("OPS_FUNCTIONS_P3_PREVIEW", "1")
        monkeypatch.setenv("OPS_P3_CORE_ORIGIN", f"http://127.0.0.1:{core.server_port}")
        monkeypatch.setenv("OPS_P3_PUBLIC_ORIGIN", ORIGIN)
        listener_app = compose_listener(SharedApplications(p4))

        listener = resources.enter_context(socket.socket())
        listener.bind(("127.0.0.1", 0))
        listener.listen(16)
        host, port = listener.getsockname()
        server = uvicorn.Server(uvicorn.Config(
            listener_app, log_level="warning", access_log=False, proxy_headers=False, lifespan="off"))
        worker = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        worker.start()

        def shutdown():
            server.should_exit = True
            worker.join(10)
            assert not worker.is_alive(), "Local Functions listener did not stop"

        resources.callback(shutdown)
        deadline = monotonic() + 10
        while not server.started and worker.is_alive() and monotonic() < deadline:
            sleep(0.05)
        assert server.started
        with httpx.Client(base_url=f"http://{host}:{port}", timeout=5, trust_env=False) as client:
            assert client.get("/api/health").json() == {"status": "ok", "service": "p4"}
            assert client.get("/api/p3/v1/health").json()["authorization_configured"]
            assert client.post(PRICE, json=price_request()).status_code == 401
            assert client.post(PRICE, json=price_request(), headers={**AUTH_HEADERS, "Origin": "https://wrong.invalid"}).status_code == 403
            assert client.post(PRICE, json=price_request(), headers={**AUTH_HEADERS, "X-CSRF-Token": "wrong-csrf"}).status_code == 403
            assert core.requests == []
            denied = client.post(PRICE, json=price_request(), headers=AUTH_HEADERS)
            assert denied.status_code == 403 and denied.json()["error"]["code"] == "PERMISSION_DENIED"
            core.module = "P3"
            approved = client.post(PRICE, json=price_request(), headers=AUTH_HEADERS)
            assert approved.status_code == 200 and approved.json()["writes_performed"] == 0
            expected = ("/api/core/v1/me/permissions",
                        {"brand_id": [BAPE_BRAND], "module_id": ["P3"], "application_id": [PRICE_APP]},
                        SESSION, None)
            assert core.requests == [expected, expected]
            payload = json.dumps(price_request()).encode("utf-8")
            chunked = client.post(PRICE, headers={**AUTH_HEADERS, "Content-Type": "application/json"},
                                  content=iter((payload[:12], payload[12:])))
            assert chunked.status_code == 411
            oversized = client.post(PRICE, headers={**AUTH_HEADERS, "Content-Type": "application/json"},
                                    content=b" " * (MAX_REQUEST_BYTES + 1))
            assert oversized.status_code == 413


def test_rapido_draft_requires_its_own_p3_grant_through_shared_listener(monkeypatch):
    async def existing_listener(scope, receive, send):
        pytest.fail("RAPIDO promotion previews must not reach P1/P4")

    with ExitStack() as resources:
        core = start_core(resources, RAPIDO_BRAND, "p4-rapido-review", "P4")
        monkeypatch.setenv("OPS_FUNCTIONS_P3_PREVIEW", "1")
        monkeypatch.setenv("OPS_P3_CORE_ORIGIN", f"http://127.0.0.1:{core.server_port}")
        monkeypatch.setenv("OPS_P3_PUBLIC_ORIGIN", ORIGIN)
        client = resources.enter_context(closing(TestClient(compose_listener(existing_listener))))
        assert client.post(RAPIDO.replace(RAPIDO_BRAND, BAPE_BRAND), json=promotion(), headers=AUTH_HEADERS).status_code == 404
        assert client.get(RAPIDO, headers=AUTH_HEADERS).status_code == 405
        assert client.post(RAPIDO, json=promotion()).status_code == 401
        bad_csrf = {**AUTH_HEADERS, "X-CSRF-Token": "incorrect"}
        assert client.post(RAPIDO, json=promotion(), headers=bad_csrf).status_code == 403
        assert core.requests == []
        for module, app in (("P4", "p4-rapido-review"), ("P3", PRICE_APP)):
            core.module, core.app = module, app
            denied = client.post(RAPIDO, json=promotion(), headers=AUTH_HEADERS)
            assert denied.status_code == 403 and denied.json() == {"error": {"code": "PERMISSION_DENIED"}}

        core.module, core.app = "P3", RAPIDO_APP
        invalid = client.post(RAPIDO, json=promotion(codes=[]), headers=AUTH_HEADERS)
        assert invalid.status_code == 422
        assert invalid.json() == {"error": {"code": "CODES_REQUIRED", "field": "codes"}}
        body = promotion(kind="QUANTITY_DISCOUNT", tiers=[{"threshold": "2", "value": "8.5"}])
        response = client.post(RAPIDO, json=body, headers=AUTH_HEADERS)
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        result = response.json()
        assert result.pop("preview_sha256") == digest(result)
        standard = result["standard"]
        assert result["standard_sha256"] == digest(standard)
        assert result["status"] == "PREVIEW_READY" and result["writes_performed"] == 0
        assert result["application_id"] == RAPIDO_APP and standard["brand_id"] == RAPIDO_BRAND
        assert standard["schema"] == "rapido-promotion-v1" and standard["state"] == "DRAFT"
        assert standard["shop_id"] == "sit-rapido-review" and standard["tiers"] == body["tiers"]
        assert standard["codes"] == ["0009", "0010", "XyZ", "xyZ"]
        expected = ("/api/core/v1/me/permissions",
                    {"brand_id": [RAPIDO_BRAND], "module_id": ["P3"], "application_id": [RAPIDO_APP]},
                    SESSION, None)
        assert core.requests == [expected] * 4


def test_default_p3_namespace_stays_closed_without_forwarding(monkeypatch):
    monkeypatch.delenv("OPS_FUNCTIONS_P3_PREVIEW", raising=False)
    monkeypatch.setenv("OPS_P3_CORE_ORIGIN", "http://127.0.0.1:9")
    monkeypatch.setenv("OPS_P3_PUBLIC_ORIGIN", ORIGIN)

    async def existing_listener(scope, receive, send):
        assert scope["path"] != "/api/p3/v1"
        assert not scope["path"].startswith("/api/p3/v1/")
        await JSONResponse({"service": "existing"})(scope, receive, send)

    with closing(TestClient(compose_listener(existing_listener))) as client:
        assert client.get("/api/health").json() == {"service": "existing"}
        assert client.get("/api/p3/v1").status_code == 404
        assert client.get("/api/p3/v1/health").status_code == 404
        assert client.post(PRICE, json=price_request()).json() == {"error": {"code": "RESOURCE_NOT_FOUND"}}
        assert client.post(RAPIDO, json=promotion(), headers=AUTH_HEADERS).status_code == 404


def test_p3_enabled_requires_both_origin_settings(monkeypatch):
    monkeypatch.setenv("OPS_FUNCTIONS_P3_PREVIEW", "1")
    monkeypatch.delenv("OPS_P3_CORE_ORIGIN", raising=False)
    monkeypatch.delenv("OPS_P3_PUBLIC_ORIGIN", raising=False)
    with pytest.raises(ValueError, match="both OPS_P3_CORE_ORIGIN and OPS_P3_PUBLIC_ORIGIN"):
        compose_listener(None)
    monkeypatch.setenv("OPS_P3_CORE_ORIGIN", "http://127.0.0.1:9")
    with pytest.raises(ValueError, match="Both P3 origin settings"):
        compose_listener(None)


def test_functions_boot_wraps_the_real_p4_entry(tmp_path, monkeypatch):
    config = tmp_path / "functions.json"
    config.write_text(json.dumps({"mode": "local_synthetic", "core_url": "http://127.0.0.1:9",
                                  "root": str(tmp_path / "p4"), "identities": {}}), encoding="utf-8")
    monkeypatch.delenv("OPS_FUNCTIONS_P3_PREVIEW", raising=False)
    monkeypatch.setattr("sys.argv", ["functions_listener", "--container", "--config", str(config)])

    def verify_startup(app, **options):
        assert options["host"] == "0.0.0.0"
        with TestClient(app) as client:
            assert client.get("/api/health").json() == {"status": "ok", "service": "p4"}
            assert client.get("/api/p3/v1/health").status_code == 404

    monkeypatch.setattr(uvicorn, "run", verify_startup)
    run_functions()


def test_streamed_p3_body_stops_at_the_validated_size(monkeypatch):
    payload = json.dumps(price_request()).encode("utf-8")
    route = PRICE.rsplit("/", 1)[-1]
    brands, application, preview = PREVIEWS[route]
    computed = []

    def record_preview(request, brand):
        computed.append(brand)
        return preview(request, brand)

    monkeypatch.setitem(PREVIEWS, route, (brands, application, record_preview))
    app = create_asgi_application(lambda *_: True)

    def check(length, events, expected_status, expected_reads):
        scope = {"type": "http", "method": "POST", "path": PRICE,
                 "headers": [(b"content-type", b"application/json"), (b"content-length", str(length).encode())]}
        output = []
        requests = iter(events)
        reads = 0

        async def receive():
            nonlocal reads
            reads += 1
            return next(requests)

        async def send(message):
            output.append(message)

        asyncio.run(app(scope, receive, send))
        assert reads == expected_reads
        if expected_status is None:
            assert output == []
        else:
            assert output[0]["status"] == expected_status

    def message(chunk, more_body=False):
        return {"type": "http.request", "body": chunk, "more_body": more_body}

    check(len(payload), [message(payload[:8], True), message(payload[8:])], 200, 2)
    check(MAX_REQUEST_BYTES, [message(payload.ljust(MAX_REQUEST_BYTES, b" "))], 200, 1)
    check(len(payload), [message(payload[:-1])], 400, 1)
    check(len(payload), [message(payload + b" ", True)], 400, 1)
    check(MAX_REQUEST_BYTES, [message(b" " * MAX_REQUEST_BYTES, True), message(b" ", True)], 413, 2)
    check(MAX_REQUEST_BYTES + 1, [], 413, 0)
    check(len(payload), [message(payload[:8], True), {"type": "http.disconnect"}], None, 2)
    assert computed == [BAPE_BRAND, BAPE_BRAND]
