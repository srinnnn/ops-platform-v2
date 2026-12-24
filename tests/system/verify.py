"""Verify a single synthetic employee against all running services over Portal HTTPS."""
from http.client import HTTPSConnection
from hashlib import sha256
import json
from pathlib import Path
import re
import ssl
import sys
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "functions"))
from p3.tests.test_previews import PRICE, price_request


def verify(run):
    client = json.loads((run / "core/client.json").read_text())
    context = ssl.create_default_context(cafile=str(run / "tls/tls.crt"))
    results = []
    origin = "https://localhost:18443"
    assert client["public_origin"] == origin
    member = {"Cookie": client["cookie"]}
    write = {**member, "Origin": origin, "X-CSRF-Token": client["csrf"]}
    expired = {"Cookie": client["expired_cookie"]}

    def request(name, path, status, headers=None, payload=None, *, html=False):
        connection = HTTPSConnection("localhost", 18443, timeout=15, context=context)
        outgoing = dict(headers or {})
        body = None
        if payload is not None:
            outgoing["Content-Type"] = "application/json"
            body = json.dumps(payload).encode()
        try:
            connection.request("POST" if payload is not None else "GET", path, body=body, headers=outgoing)
            response = connection.getresponse()
            raw = response.read(2_000_000)
            if response.status != status:
                # Report stable error identifiers only; never dump private fixture bodies.
                code = ""
                try:
                    error = json.loads(raw)
                    code = error.get("code") or error.get("detail") or error.get("error", {}).get("code")
                except (ValueError, AttributeError):
                    pass
                safe = code if isinstance(code, str) and re.fullmatch("[A-Z_0-9]{1,72}", code) else ""
                raise AssertionError(f"{name}: expected {status}, got {response.status} {safe}")
            if html:
                assert "text/html" in response.getheader("Content-Type", ""), name
            results.append({"check": name, "status": response.status})
            print(f"{name}: {status}", flush=True)
            if html:
                return raw.decode()
            return json.loads(raw) if 200 <= status < 300 else None
        finally:
            connection.close()

    portal = request("Portal application HTML", "/", 200, html=True)
    assert 'id="root"' in portal and "/assets/" in portal
    me = "/api/core/v1/me"
    request("Core denies anonymous", me, 401)
    request("Core denies expired session", me, 401, expired)
    assert request("Core employee identity", me, 200, member)["employee_id"] == client["employee_id"]
    for domain, scope in client["scopes"].items():
        query = urlencode({"brand_id": scope["brand_id"], "application_id": scope["application_id"], "module_id": domain})
        reply = request(f"Core {domain} grant", me + "/permissions?" + query, 200, member)
        assert reply["employee_id"] == client["employee_id"] and reply["brand_id"] == scope["brand_id"]
        assert any(row["application_id"] == scope["application_id"] and row["module_id"] == domain and row["action"] == "view"
                   for row in reply["permissions"])

    def check_tasks(name, modules, **filters):
        path = me + "/platform-tasks" + ("?" + urlencode(filters) if filters else "")
        reply = request(name, path, 200, member)
        assert reply["source"] == "core_executions" and not reply["next_cursor"], name
        actual = sorted((item["execution_id"], item["task_id"], item["brand_id"], item["application_id"])
                        for item in reply["items"])
        expected = sorted(("fixture-execution-" + module, "fixture-task-" + module,
                           client["scopes"][module]["brand_id"], client["scopes"][module]["application_id"])
                          for module in modules)
        assert actual == expected, name

    p1 = client["scopes"]["P1"]
    p1_filters = {"module_id": "P1", "brand_id": p1["brand_id"], "application_id": p1["application_id"]}
    check_tasks("Both synthetic executions visible", ("P1", "P2"))
    for key, value in p1_filters.items():
        check_tasks("P1 filters by " + key, ("P1",), **{key: value})
    check_tasks("P1 initial task scope", ("P1",), **p1_filters)

    p2 = "/workbench/p2"
    brand = "?brand=FIXTURE"
    request("P2 standalone page retired", p2 + "/" + brand, 404, member)
    request("P2 standalone script retired", p2 + "/app.js", 404, member)
    assert request("P2 local worker health", p2 + "/healthz", 200) == {"ok": True}
    request("P2 denies anonymous", p2 + "/auth/me" + brand, 401)
    actor = request("P2 employee and brand", p2 + "/auth/me" + brand, 200, member)
    assert actor["username"] == client["employee_id"] and actor["auth_mode"] == "core" and actor["role"] == "member"
    board = p2 + "/api/huopan/boards"
    active = board + "/active" + brand
    assert request("P2 initial synthetic board", board + brand, 200, member)["active_id"] == "fixture-board-a"
    token = request("P2 workbench configuration", p2 + "/api/config" + brand, 200, member)["token"]
    assert token
    board_headers = {**write, "X-Workbench-Token": token}
    choice = {"board_id": "fixture-board-b"}
    request("P2 rejects wrong CSRF", active, 403, {**board_headers, "X-CSRF-Token": "mismatch"}, choice)
    assert request("Denied P2 operation preserved state", board + brand, 200, member)["active_id"] == "fixture-board-a"
    assert request("P2 changes synthetic board", active, 200, board_headers, choice)["active_id"] == "fixture-board-b"
    assert request("P2 persisted board readback", board + brand, 200, member)["active_id"] == "fixture-board-b"

    request("P3 denies anonymous preview", PRICE, 401, payload=price_request())
    preview = request("P3 read-only price calculation", PRICE, 200, write, price_request())
    assert preview["status"] == "PREVIEW_READY" and preview["writes_performed"] == 0
    assert [(row["difference"], row["state"]) for row in preview["rows"]] == [("-0.01", "CHANGE"), ("0.00", "UNCHANGED")]

    tasks = "/api/p4/v2/tasks"
    request("P4 denies anonymous", tasks, 401)
    assert request("P4 employee workspace list", tasks, 200, member) == {"items": [], "next_cursor": None}
    manifest = b"synthetic file declaration for an unuploaded draft"
    form = {"filename": "fixture.xlsx", "size": len(manifest), "sha256": sha256(manifest).hexdigest()}
    draft_headers = {**write, "Idempotency-Key": "system-run-fixture-draft"}
    draft = request("P4 creates Core-backed draft", tasks + "/drafts", 201, draft_headers, form)
    task_id = draft["task_id"]
    assert draft["state"] == "AWAITING_UPLOAD"
    replay = request("P4 idempotent draft replay", tasks + "/drafts", 201, draft_headers, form)
    assert replay["task_id"] == task_id
    items = request("P4 lists one persisted draft", tasks, 200, member)["items"]
    assert [item["task_id"] for item in items] == [task_id]
    check_tasks("P1 task scope unchanged after P4 draft", ("P1",), **p1_filters)
    assert request("Core employee remains active", me, 200, member)["employee_id"] == client["employee_id"]
    (run / "results.json").write_text(json.dumps({"checks": results, "count": len(results),
        "scope": "isolated three-container integration, one synthetic employee session"}))


if __name__ == "__main__":
    verify(Path(sys.argv[1]))
