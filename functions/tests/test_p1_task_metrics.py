from datetime import datetime

from fastapi import FastAPI
from fastapi.testclient import TestClient

from p1_platform.task_metrics import TASK_METRICS_PATH, install_task_metrics


def test_dashboard_scope_and_snapshot(monkeypatch):
    class Ledger:
        def metrics_snapshot(self):
            rows = {}
            for key, stamp, state, batch in (
                ("a", "2026-11-16T00:00:00+08:00", "queued", None),
                ("b", "2026-11-15T23:59:59+08:00", "running", None),
                ("c", "2026-11-16T08:00:00+08:00", "running", None),
                ("d", "2026-11-16T08:00:00+08:00", "queued", "batch"),
            ):
                rows[key] = {
                    "job_id": key, "created_at": stamp, "state": state,
                    "batch_id": batch, "started_at": stamp if state == "running" else None,
                }
            return datetime.fromisoformat("2026-11-16T10:05:00+08:00"), rows, {"b", "c"}

    monkeypatch.setenv("P1_TASK_METRICS_READ_TOKEN", "test-token")
    monkeypatch.setenv("P1_TASK_METRICS_LEDGER_CONFIRMED", "1")
    monkeypatch.setenv("P1_TASK_METRICS_RETRY_ID_CONFIRMED", "1")
    app = FastAPI()
    install_task_metrics(app, Ledger(), "sample-store", "report-test")
    query = {"brand_id": "sample-store", "application_id": "report-test"}
    headers = {"Authorization": "Bearer test-token"}
    with TestClient(app) as client:
        assert client.get(TASK_METRICS_PATH, params=query).status_code == 401
        assert client.get(TASK_METRICS_PATH, params={**query, "other": "1"}, headers=headers).status_code == 422
        assert client.get(
            TASK_METRICS_PATH, params={**query, "brand_id": "other"}, headers=headers
        ).status_code == 404
        response = client.get(TASK_METRICS_PATH, params=query, headers=headers)
    assert response.status_code == 200
    metrics = response.json()
    assert metrics["coverage"]["source"] == "P1"
    assert metrics["coverage"]["platform_wide"] is False
    assert metrics["created_task_count"] == 2
    assert metrics["running_application_count"] == 1
    assert metrics["queued_task_count"] == 1
    assert metrics["window_start"] == "2026-11-16T00:00:00+08:00"

    monkeypatch.delenv("P1_TASK_METRICS_RETRY_ID_CONFIRMED")
    app = FastAPI()
    install_task_metrics(app, Ledger(), "sample-store", "report-test")
    with TestClient(app) as client:
        metrics = client.get(TASK_METRICS_PATH, params=query, headers=headers).json()
    assert metrics["created_task_count"] is None
    assert metrics["coverage"]["metrics"]["created_task_count"] == "UNAVAILABLE"


def test_missing_configuration_duplicate_headers_and_failed_ledger(monkeypatch):
    class Ledger:
        def metrics_snapshot(self):
            raise ValueError("invalid snapshot")

    query = {"brand_id": "sample-store", "application_id": "report-test"}
    monkeypatch.delenv("P1_TASK_METRICS_READ_TOKEN", raising=False)
    app = FastAPI()
    install_task_metrics(app, Ledger(), **query)
    with TestClient(app) as client:
        assert client.get(TASK_METRICS_PATH, params=query).status_code == 503
    monkeypatch.setenv("P1_TASK_METRICS_READ_TOKEN", "test-token")
    app = FastAPI()
    install_task_metrics(app, Ledger(), **query)
    headers = [("Authorization", "Bearer test-token")]
    with TestClient(app) as client:
        assert client.get(TASK_METRICS_PATH, params=query, headers=headers * 2).status_code == 401
        assert client.get(TASK_METRICS_PATH, params=list(query.items()) * 2, headers=headers).status_code == 422
        response = client.get(TASK_METRICS_PATH, params=query, headers=headers)
        assert response.status_code == 503
        assert "created_task_count" not in response.json()
