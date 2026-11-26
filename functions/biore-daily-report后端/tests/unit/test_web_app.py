from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

from fastapi.testclient import TestClient

from biore_daily_report.application.result_service import RunResult
from biore_daily_report.core.models import Issue, RunStatus, Severity
from biore_daily_report.web.app import create_app
from biore_daily_report.web.auth import AuthSettings


def _fake_pipeline(
    report_date: date,
    template: Path,
    input_dir: Path,
    output_root: Path,
    page_input: Path | None,
) -> RunResult:
    assert template.is_file()
    assert len(list(input_dir.iterdir())) == 4
    assert page_input is not None and page_input.is_file()
    target = output_root / report_date.isoformat()
    target.mkdir(parents=True)
    report = target / "日报.xlsx"
    exceptions = target / "异常清单.xlsx"
    manifest = target / "run_manifest.json"
    report.write_bytes(b"report")
    exceptions.write_bytes(b"exceptions")
    manifest.write_text("{}", encoding="utf-8")
    return RunResult(
        status=RunStatus.COMPLETED_WITH_WARNINGS,
        report_path=report,
        exception_path=exceptions,
        manifest_path=manifest,
        issues=(Issue(code="KNOWN_WARNING", severity=Severity.WARNING, message="已知警告"),),
    )


def _xlsx(name: str) -> tuple[str, bytes, str]:
    return name, b"PK-test", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def test_unregistered_portal_blocks_business_and_hides_api_docs(tmp_path: Path) -> None:
    app = create_app(tmp_path / "web", auth_settings=AuthSettings(service_key=""))
    with TestClient(app) as client:
        for path in ("/api/health", "/api/public-config"):
            assert client.get(path).status_code == 200
        for path in ("/", "/install.html", "/docs", "/redoc", "/openapi.json"):
            assert client.get(path).status_code == 404
        for method, path in (("GET", "/api/session"), ("POST", "/api/runs"),
                             ("POST", "/api/batches"), ("POST", "/api/templates/calendar"),
                             ("GET", "/api/extensions/download"),
                             ("GET", "/api/runs/" + "0" * 32 + "/files/report")):
            assert client.request(method, path).status_code == 503
        assert not list((tmp_path / "web").rglob("uploads"))


def test_web_run_upload_status_and_download(tmp_path: Path) -> None:
    app = create_app(
        tmp_path / "web", runner=_fake_pipeline, auth_settings=AuthSettings(mode="local")
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/runs",
            data={"report_date": "2026-09-29"},
            files=[
                ("template", _xlsx("template.xlsx")),
                ("page_input", _xlsx("pages.xlsx")),
                ("inputs", _xlsx("i1.xlsx")),
                ("inputs", ("i2.xls", b"xls", "application/vnd.ms-excel")),
                ("inputs", _xlsx("i3.xlsx")),
                ("inputs", _xlsx("i4.xlsx")),
            ],
        )
        assert response.status_code == 202
        job_id = response.json()["job_id"]
        for _ in range(100):
            payload = client.get(f"/api/runs/{job_id}").json()
            if payload["state"] not in {"queued", "running"}:
                break
            time.sleep(0.01)
        assert payload["state"] == "succeeded"
        assert payload["run_status"] == "completed_with_warnings"
        assert payload["issues"][0]["code"] == "KNOWN_WARNING"
        report = client.get(payload["downloads"]["report"])
        assert report.status_code == 200
        assert report.content == b"report"


def test_web_requires_exactly_four_input_files(tmp_path: Path) -> None:
    app = create_app(
        tmp_path / "web", runner=_fake_pipeline, auth_settings=AuthSettings(mode="local")
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/runs",
            data={"report_date": "2026-09-29"},
            files=[
                ("template", _xlsx("template.xlsx")),
                ("page_input", _xlsx("pages.xlsx")),
                ("inputs", _xlsx("only-one.xlsx")),
            ],
        )
    assert response.status_code == 400
    assert response.json()["detail"] == "必须上传且只能上传4份后台导出文件"


def test_core_file_job_permissions_and_isolated_storage(tmp_path: Path, monkeypatch) -> None:
    import httpx
    from p1_platform import CoreBoundary

    grants = {"alice": {"view", "execute"}, "bob": {"view"}}
    public_origin = "https://p1.test"

    def core(request: httpx.Request) -> httpx.Response:
        session = request.headers.get("cookie", "").removeprefix("__Host-ops-core-session=")
        if session == "unavailable":
            return httpx.Response(503)
        if session not in grants:
            return httpx.Response(401)
        if request.url.path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": session})
        assert request.url.path == "/api/core/v1/me/permissions"
        assert dict(request.url.params) == {
            "brand_id": "biore", "module_id": "P1", "application_id": "daily"
        }
        return httpx.Response(200, json={
            "employee_id": session,
            "brand_id": "biore",
            "permissions": [
                {"module_id": "P1", "application_id": "daily", "action": action}
                for action in grants[session]
            ],
        })

    boundary = CoreBoundary(
        "http://127.0.0.1:19000", public_origin, "biore", "daily", tmp_path / "core",
        transport=httpx.MockTransport(core),
    )
    monkeypatch.setenv("P1_MODE", "core")
    monkeypatch.setattr(CoreBoundary, "from_environment", lambda: boundary)
    app = create_app(runner=_fake_pipeline, auth_settings=AuthSettings(mode="local"))
    assert app.state.job_manager.data_root == boundary.state_dir / "biore"
    csrf = {"Origin": public_origin, "X-CSRF-Token": "test-csrf"}
    with TestClient(app, base_url=public_origin) as client:
        assert client.get("/api/health").status_code == 200
        assert client.get("/api/runs").status_code == 401
        client.cookies.set("__Host-ops-core-session", "alice")
        client.cookies.set("__Host-ops-core-csrf", "test-csrf")
        assert client.post("/api/runs").status_code == 403
        assert client.post("/api/collections", headers=csrf).status_code == 503
        assert client.post("/api/batches", headers=csrf, data={
            "start_date": "2026-09-29", "end_date": "2026-09-29", "mode": "chrome"
        }).status_code == 503
        assert client.post("/api/auth/login", headers=csrf).status_code == 404
        assert client.get("/api/shared").status_code == 200
        assert client.get("/api/shared/maintenance/details").status_code == 403
        assert client.post("/api/shared/pause", headers=csrf).status_code == 403
        response = client.post(
            "/api/runs",
            headers={**csrf, "Idempotency-Key": "same-key"},
            data={"report_date": "2026-09-29"},
            files=[
                ("template", _xlsx("template.xlsx")),
                ("page_input", _xlsx("pages.xlsx")),
                *[("inputs", _xlsx(f"input{i}.xlsx")) for i in range(4)],
            ],
        )
        assert response.status_code == 202
        job = f"/api/runs/{response.json()['job_id']}"
        for _ in range(100):
            payload = client.get(job).json()
            if payload["state"] not in {"queued", "running"}:
                break
            time.sleep(0.01)
        assert payload["state"] == "succeeded"
        assert payload["downloads"]["report"] == f"/p1/biore/daily{job}/files/report"
        assert client.get(f"{job}/files/report").status_code == 403
        assert client.post(f"{job}/files/report/access-authorizations", headers=csrf).status_code == 409
        client.cookies.set("__Host-ops-core-session", "bob")
        assert client.get("/api/runs").json() == []
        assert client.get(job).status_code == 404
        assert client.post(f"{job}/files/report/access-authorizations", headers=csrf).status_code == 404
        grants["bob"].add("execute")
        second = client.post(
            "/api/runs",
            headers={**csrf, "Idempotency-Key": "same-key"},
            data={"report_date": "2026-09-29"},
            files=[
                ("template", _xlsx("template.xlsx")),
                ("page_input", _xlsx("pages.xlsx")),
                *[("inputs", _xlsx(f"input{i}.xlsx")) for i in range(4)],
            ],
        )
        assert second.status_code == 202
        assert second.json()["job_id"] != response.json()["job_id"]
        app.state.job_manager.enqueue(lambda: None).result(timeout=5)
        client.cookies.set("__Host-ops-core-session", "unavailable")
        assert client.get(job).status_code == 503
        client.cookies.set("__Host-ops-core-session", "alice")
        grants["alice"].clear()
        assert client.get(job).status_code == 403


def test_upload_submission_replay_and_cleanup(tmp_path: Path) -> None:
    root = tmp_path / "retry-ledger"

    def make_app():
        return create_app(root, runner=_fake_pipeline, auth_settings=AuthSettings(mode="local"))

    def submit(client, final_name="input_4.xlsx", final_content=b"same"):
        return client.post(
            "/api/runs",
            data={"report_date": "2026-09-29"},
            headers={"Idempotency-Key": "one-submission"},
            files=[
                ("template", _xlsx("template.xlsx")),
                ("page_input", _xlsx("pages.xlsx")),
                *[("inputs", _xlsx(f"input_{i}.xlsx")) for i in range(1, 4)],
                ("inputs", (final_name, final_content)),
            ],
        )

    app = make_app()
    with TestClient(app) as client:
        assert submit(client, final_name="wrong.txt").status_code == 400
        assert not list(root.rglob("uploads"))
        assert not app.state.job_manager.list()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: submit(client), range(2)))
        assert [r.status_code for r in results] == [202, 202]
        job_id = results[0].json()["job_id"]
        assert results[1].json()["job_id"] == job_id
        assert submit(client, final_content=b"changed").status_code == 409
        app.state.job_manager.enqueue(lambda: None).result(timeout=5)
        assert client.get(f"/api/runs/{job_id}").json()["state"] == "succeeded"
    restarted = make_app()
    with TestClient(restarted) as client:
        assert submit(client).json()["job_id"] == job_id
        assert len(restarted.state.job_manager.list()) == 1
        assert list((root / "staging").iterdir()) == []
