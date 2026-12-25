from contextlib import closing
import json
import sys

from fastapi.testclient import TestClient
import httpx
import pytest

from p4 import cli, platform
from p4.cli import enable_container_health
from p4.platform import create_app


def test_container_exposes_health_but_keeps_synthetic_routes_on_loopback(tmp_path):
    app = create_app("http://127.0.0.1:9", tmp_path, {})
    enable_container_health(app)
    try:
        with TestClient(app, client=("192.0.2.1", 54321)) as remote:
            response = remote.get("/api/health")
            assert response.status_code == 200 and response.json() == {"status": "ok", "service": "p4"}
            response = remote.get("/openapi.json", headers={"Host": "127.0.0.1", "X-Forwarded-For": "127.0.0.1"})
            assert response.status_code == 403 and response.json()["detail"] == "LOCAL_CLIENT_REQUIRED"
        with TestClient(app, client=("127.0.0.1", 54321)) as loopback:
            assert loopback.get("/openapi.json").status_code == 200
    finally:
        app.state.store.db.close()


def test_missing_review_tools_cannot_create_or_dispatch_even_with_an_old_task(tmp_path, monkeypatch):
    def unexpected(*args, **kwargs):
        raise AssertionError("unregistered tools must not contact Core")

    monkeypatch.setattr(platform.CoreClient, "request", unexpected)
    app = create_app("http://127.0.0.1:9", tmp_path, {"test": "subject"})
    store = app.state.store
    try:
        headers = {"X-P4-Identity": "test", "Idempotency-Key": "request"}
        body = {"tool": "external", "brand_id": "example", "application_id": "app",
                "shop_id": "shop", "operation": "review", "standard_sha256": "0" * 64}
        existing = store.create("subject", "fixture", body)
        with TestClient(app, headers=headers) as client:
            assert client.post("/api/p4/v1/tasks", json=body).status_code == 422
            task_url = "/api/p4/v1/tasks/" + existing["task_id"]
            assert client.post(task_url + "/dispatch").status_code == 422
            assert client.get(task_url, headers={"X-P4-Identity": "unknown"}).status_code == 401
        assert store.get(existing["task_id"]) == existing
        assert store.db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] == 1
    finally:
        store.db.close()


def test_unknown_profiles_fail_before_loading_business_services(tmp_path, monkeypatch):
    target = tmp_path / "must-not-exist"
    config = tmp_path / "profile.json"
    config.write_text(json.dumps({"mode": "external", "root": str(target)}), encoding="utf-8")
    for args in (["--config", str(config)], ["--external-from-env", "--container"]):
        monkeypatch.setattr(sys, "argv", ["p4", *args])
        with pytest.raises(SystemExit) as stopped:
            cli.main()
        assert stopped.value.code == 2
    base = {"mode": "local_synthetic", "root": str(target), "core_url": "http://127.0.0.1:9", "identities": {}}
    monkeypatch.setattr(cli, "create_app", lambda *a, **kw: pytest.fail("invalid profile reached factory"))
    monkeypatch.setattr(sys, "argv", ["p4", "--config", str(config)])
    for key in ("review_pilots", "daily_report", "tools"):
        config.write_text(json.dumps({**base, key: {}}), encoding="utf-8")
        with pytest.raises(SystemExit) as stopped:
            cli.main()
        assert stopped.value.code == 2
    with pytest.raises(TypeError):
        create_app(base["core_url"], target, {}, review_pilots=[])
    with pytest.raises(ValueError, match="REAL_IDENTITY_CONTRACT_PENDING"):
        create_app(base["core_url"], target, {}, mode="production")
    assert not target.exists()


def test_original_read_rechecks_owner_and_current_grant(tmp_path, monkeypatch):
    assert not platform.TOOLS
    grants = ["view"]
    checked = []

    def core(self, request):
        assert request.method == "GET"
        user = request.headers["X-Synthetic-Identity"]
        if request.url.path == "/api/core/v1/me":
            return httpx.Response(200, json={"employee_id": user})
        assert user == "owner" and request.url.path == "/api/core/v1/me/permissions"
        checked.append(dict(request.url.params))
        return httpx.Response(200, json={"permissions": [{"action": action} for action in grants]})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", core)
    app = create_app("http://127.0.0.1:9", tmp_path, {"one": "owner", "two": "other"})
    store = app.state.store
    with closing(store.db), TestClient(app) as client:
        scope = {"brand_id": "example", "application_id": "p4-review"}
        task = store.create("owner", "original", {**scope, "tool": "external"}, state="UNKNOWN")
        path = "/api/p4/v1/tasks/" + task["task_id"]
        owner = {"X-P4-Identity": "one"}
        assert client.get(path, headers={"X-P4-Identity": "two"}).status_code == 403
        assert client.get(path, headers=owner).json() == task
        grants.clear()
        assert client.get(path, headers=owner).status_code == 403
        assert checked == [{**scope, "module_id": "P4"}] * 2
        assert store.get(task["task_id"]) == task


def test_uncertain_dispatch_preserves_the_original_and_blocks_resend(tmp_path, monkeypatch):
    sent = []

    def core(self, request):
        if request.method == "GET":
            if request.url.path == "/api/core/v1/me":
                return httpx.Response(200, json={"employee_id": "owner"})
            assert request.url.path == "/api/core/v1/me/permissions"
            return httpx.Response(200, json={"permissions": [{"action": "execute"}]})
        assert request.method == "POST" and request.url.path == "/api/core/v1/automation/executions"
        sent.append(json.loads(request.content)["idempotency_key"])
        raise httpx.ReadTimeout("lost receipt")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", core)
    monkeypatch.setattr(platform, "TOOLS", frozenset({"synthetic"}))
    app = create_app("http://127.0.0.1:9", tmp_path, {"one": "owner"})
    store = app.state.store
    body = {"brand_id": "example", "application_id": "p4-review", "shop_id": "shop",
            "tool": "synthetic", "operation": "review", "standard_sha256": "a" * 64}
    headers = {"X-P4-Identity": "one", "Idempotency-Key": "original"}
    with closing(store.db), TestClient(app, headers=headers) as client:
        tasks = "/api/p4/v1/tasks"
        first = client.post(tasks, json=body)
        assert first.status_code == 201
        tid = first.json()["task_id"]
        dispatch = tasks + "/" + tid + "/dispatch"
        assert client.post(dispatch).status_code == 503
        unknown = store.get(tid)
        assert unknown["state"] == "UNKNOWN"
        assert client.post(tasks, json=body).json() == unknown
        assert client.post(tasks, json={**body, "shop_id": "other"}).status_code == 409
        assert client.post(dispatch).status_code == 409
        assert store.get(tid) == unknown and sent == [tid]
