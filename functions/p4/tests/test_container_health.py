from fastapi.testclient import TestClient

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
    from p4 import platform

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
    import json
    import sys
    import pytest
    from p4 import cli

    target = tmp_path / "must-not-exist"
    config = tmp_path / "profile.json"
    config.write_text(json.dumps({"mode": "external", "root": str(target)}), encoding="utf-8")
    for args in (["--config", str(config)], ["--external-from-env", "--container"]):
        monkeypatch.setattr(sys, "argv", ["p4", *args])
        with pytest.raises(SystemExit) as stopped:
            cli.main()
        assert stopped.value.code == 2
    assert not target.exists()
