"""Local contract checks for P1. Fixtures never connect to a real Core."""

import asyncio
from datetime import date
import json
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
import httpx
import pytest

from p1_platform import Actor, CoreBoundary
from p1_platform.boundary import CSRF_COOKIE, SESSION_COOKIE
from p1_platform.dictionary import DictionaryPending, read_dictionary
from p1_platform.gateway import create_app
from p1_platform.report_periods import week_calendar, week_number
from p1_platform.values import ReaderError, as_decimal, as_rate, require_headers
from p1_platform.workspace import DailyWorkspaces
from platform_task_workspace import WorkspaceError

CORE = "https://core.invalid"
PORTAL = "https://portal.invalid"
SCOPE = ("sample-store", "sample-report")


def request(**overrides):
    headers = {"origin": PORTAL, "x-csrf-token": "proof",
               "cookie": f"{SESSION_COOKIE}=session; {CSRF_COOKIE}=proof", **overrides}
    return Request({"type": "http", "method": "POST",
                    "headers": [(k.encode(), v.encode()) for k, v in headers.items()]})


@pytest.fixture
def config(tmp_path, monkeypatch):
    for key, value in (("CORE_ORIGIN", CORE), ("PUBLIC_ORIGIN", PORTAL), ("BRAND_ID", SCOPE[0]),
                       ("APPLICATION_ID", SCOPE[1]), ("MODE", "core"), ("STATE_DIR", str(tmp_path))):
        monkeypatch.setenv("P1_" + key, value)
    monkeypatch.setenv("P1_WORKSPACE_STORAGE", "local")
    return tmp_path


def test_no_implicit_remote_binding_or_storage_fallback(config, monkeypatch):
    for name in ("core", "remote", ""):
        monkeypatch.setenv("P1_WORKSPACE_STORAGE", name)
        with pytest.raises(ValueError, match="Unsupported P1 workspace"):
            CoreBoundary.from_environment()
    monkeypatch.setenv("P1_MODE", "standalone")
    assert CoreBoundary.from_environment() is None
    remote = DailyWorkspaces(object())
    boundary = CoreBoundary(CORE, PORTAL, *SCOPE, config, workspace=remote)
    assert boundary.workspace is remote and boundary.objects is None
    assert not list(config.rglob("*.sqlite3"))


def test_owner_survives_restart_and_cannot_be_replaced(config):
    actor = Actor("employee", *SCOPE)
    CoreBoundary.from_environment().objects.record("file", "original", actor)
    store = CoreBoundary.from_environment().objects
    store.require("file", "original", actor)
    with pytest.raises(HTTPException) as caught:
        store.record("file", "original", Actor("other", *SCOPE))
    assert caught.value.status_code == 404
    for scope in (("second", SCOPE[1]), (SCOPE[0], "another")):
        with pytest.raises(HTTPException) as caught:
            store.require("file", "original", Actor("employee", *scope))
        assert caught.value.status_code == 404
    store.require("file", "original", actor)


def test_gateway_routes_require_distinct_workers_and_known_scope(config, monkeypatch):
    example = Path(__file__).parents[1] / "config/p1-routes.example.json"
    monkeypatch.setenv("P1_ROUTES_FILE", str(example))
    with TestClient(create_app(), base_url=PORTAL) as client:
        assert client.get("/p1/second/sample-report/").status_code == 404
        assert client.get("/p1/sample-store/another/").status_code == 404
        assert client.get("/p1/sample-store/sample-report/").status_code == 401
        assert client.get("/p1/sample-store/sample-report/api/p1/v1/task-metrics/summary").status_code == 404
        assert client.get("/", headers={"Host": "other.invalid"}).status_code == 400
    row, = json.loads(example.read_bytes())
    routes = config / "routes.json"
    monkeypatch.setenv("P1_ROUTES_FILE", str(routes))
    for invalid in ([], [row, row], [row, {**row, "brand_id": "other"}],
                    [{**row, "upstream": "https://external.invalid"}]):
        routes.write_text(json.dumps(invalid), encoding="utf-8")
        with pytest.raises(ValueError):
            create_app()


def test_write_requires_session_scope_and_matching_grant(config):
    calls = []

    def core(req):
        calls.append(req.url.path)
        assert req.headers["cookie"] == f"{SESSION_COOKIE}=session"
        data = {"employee_id": "employee"}
        if req.url.path.endswith("/permissions"):
            assert dict(req.url.params) == {"brand_id": SCOPE[0], "module_id": "P1", "application_id": SCOPE[1]}
            data.update(brand_id=SCOPE[0], permissions=[{"application_id": SCOPE[1], "module_id": "P1",
                                                       "action": "view"}])
        return httpx.Response(200, json=data)

    boundary = CoreBoundary(CORE, PORTAL, *SCOPE, config, transport=httpx.MockTransport(core))
    for headers, status in (({"x-p1-brand-id": "other"}, 404), ({"x-p1-application-id": "other"}, 404),
                            ({"origin": "https://other.invalid"}, 403), ({"x-csrf-token": "wrong"}, 403),
                            ({"cookie": ""}, 401)):
        with pytest.raises(HTTPException) as caught:
            asyncio.run(boundary.authorize(request(**headers), "view"))
        assert caught.value.status_code == status
    assert not calls
    assert asyncio.run(boundary.authorize(request(), "view")) == Actor("employee", *SCOPE)
    with pytest.raises(HTTPException) as caught:
        asyncio.run(boundary.authorize(request(), "execute"))
    assert caught.value.status_code == 403


def test_unconfirmed_dictionary_can_retry_same_task_without_leaking_session(config, monkeypatch):
    monkeypatch.setenv("OPS_BUSINESS_CORE_WORKLOAD_SECRET", "fixture")
    bindings = []
    data = {"catalog_version": "old", "catalog_sha256": "a" * 64, "brand_id": SCOPE[0], "mappings": []}

    def core(req):
        if req.method == "PUT":
            assert "cookie" in req.headers and "authorization" not in req.headers
            bindings.append(req.url.path)
            return httpx.Response(200, json={"binding_id": "bound"})
        assert "cookie" not in req.headers
        if req.method == "POST":
            assert req.headers["authorization"] == "Bearer fixture"
            assert json.loads(req.content)["task_id"] == "one"
            return httpx.Response(200, json={"token_type": "Bearer", "access_token": "scoped"})
        assert req.headers["authorization"] == "Bearer scoped"
        assert req.url.params["catalog_version"] == "current"
        return httpx.Response(200, json=data)

    boundary = CoreBoundary(CORE, PORTAL, *SCOPE, config, transport=httpx.MockTransport(core))
    with pytest.raises(DictionaryPending):
        asyncio.run(read_dictionary(boundary, request(), "one", "report", "current"))
    data["catalog_version"] = "current"
    assert asyncio.run(read_dictionary(boundary, request(), "one", "report", "current")) == data
    assert bindings == ["/api/core/v1/service-task-bindings/one"] * 2


def test_workspace_conflict_reloads_original_and_keeps_concurrent_changes():
    class Client:
        brand_id, application_id = SCOPE
        revision = 1

        def get(self, task):
            assert task == "original"
            return {"task_id": task, "employee_id": "employee", "revision": self.revision,
                    "payload": {"run": {"owner_id": "employee", "job_id": task}, "files": {},
                                "work": {"other": self.revision}}}

        def replace(self, task, revision, payload, summary):
            assert task == summary["task_id"] == "original"
            if revision == 1:
                self.revision = 2
                raise WorkspaceError(409, "TASK_WORKSPACE_REVISION_CONFLICT")
            assert revision == 2
            return {**self.get(task), "payload": payload}

    workspace = DailyWorkspaces(Client())
    result = workspace.change("original", "employee", lambda row: row["work"].update(archive="pending"))
    assert result["payload"]["work"] == {"other": 2, "archive": "pending"}
    with pytest.raises(HTTPException) as caught:
        workspace.get("original", "another")
    assert caught.value.status_code == 404


def test_missing_input_is_not_zero_and_week_calendar_handles_leap_year():
    assert as_rate(None, "rate", 1) is None
    assert as_rate("0%", "rate", 1) == 0
    for value in (None, "--", "NaN", "Infinity"):
        with pytest.raises(ReaderError):
            as_decimal(value, "amount", 1)
    with pytest.raises(ReaderError):
        require_headers({"date": 0}, ["amount"], Path("sample.xlsx"))
    assert week_number(date(2012, 12, 31)) == 54
    assert week_calendar(2012)[-1][2] == week_calendar(2013)[0][2]
