"""Synthetic loopback P3 proof using the real shared Functions listener and Core authorizer."""

import json
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit

import httpx
import uvicorn
from starlette.middleware.wsgi import WSGIMiddleware

from p3.api import BAPE_BRAND, PRICE_APP, create_application
from p3.auth import CoreEmployeeAuthorizer
from p3.tests.test_previews import PRICE, price_request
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
            "brand_id": BAPE_BRAND,
            "permissions": [{"module_id": self.server.module, "application_id": PRICE_APP, "action": "view"}],
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def test_preview_requires_a_p3_grant_through_the_shared_listener():
    with ExitStack() as resources:
        state = Path(resources.enter_context(TemporaryDirectory(prefix="p3-p4-")))
        core = resources.enter_context(HTTPServer(("127.0.0.1", 0), CoreFixture))
        core.module = "P1"
        core.requests = []
        thread = Thread(target=core.serve_forever, daemon=True)
        thread.start()
        resources.callback(lambda: (core.shutdown(), thread.join(5)))

        p4 = create_app("http://127.0.0.1:9", state, {})
        enable_container_health(p4)
        resources.callback(p4.state.store.db.close)
        shared = SharedApplications(p4)
        preview = WSGIMiddleware(create_application(
            CoreEmployeeAuthorizer(f"http://127.0.0.1:{core.server_port}", ORIGIN),
        ))

        async def local_shared_listener(scope, receive, send):
            if scope["type"] == "http" and scope["path"].startswith("/api/p3/v1/"):
                return await preview(scope, receive, send)
            return await shared(scope, receive, send)

        listener = resources.enter_context(socket.socket())
        listener.bind(("127.0.0.1", 0))
        listener.listen(16)
        host, port = listener.getsockname()
        server = uvicorn.Server(uvicorn.Config(
            local_shared_listener, log_level="warning", access_log=False, proxy_headers=False, lifespan="off"))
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
