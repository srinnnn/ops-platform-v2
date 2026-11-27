import json

import httpx
from fastapi.testclient import TestClient

from p1_platform import CoreBoundary
from biore_daily_report.application.task_dictionary import i1_headers
from biore_daily_report.web.app import create_app
from test_web_app import _fake_pipeline, _xlsx


def test_dictionary_wait_bind_pin_resume_and_run(monkeypatch, tmp_path):
    public = "https://portal.invalid"
    report = "测试报表"
    sha = "a" * 64
    policy = dict(mapping_id="i1", field_id="count", type_unit="人数", rule="", header="访客数")
    config = tmp_path / "i1.json"
    config.write_text(json.dumps([policy]), encoding="utf-8")
    stage = {"ready": False, "count": 0, "employee": "tester"}

    def core(request):
        route = request.url.path
        if route.endswith("/me"):
            return httpx.Response(200, json={"employee_id": stage["employee"]})
        if route.endswith("/me/permissions"):
            return httpx.Response(200, json={
                "employee_id": stage["employee"], "brand_id": "biore",
                "permissions": [dict(module_id="P1", application_id="daily", action=a) for a in ("view", "execute")],
            })
        if "/service-task-bindings/" in route:
            assert request.method == "PUT" and request.headers.get("x-csrf-token") == "abc"
            assert "__Host-ops-core-session=" in request.headers["cookie"]
            assert json.loads(request.content)["report"] == report
            return httpx.Response(200, json={"binding_id": "bound"})
        assert "cookie" not in request.headers
        if route.endswith("/service-credentials"):
            assert request.headers["authorization"] == "Bearer synthetic-workload"
            return httpx.Response(200, json={"access_token": "synthetic-task", "token_type": "Bearer"})
        assert route.endswith("/field-dictionary") and request.headers["authorization"] == "Bearer synthetic-task"
        if stage.get("history"):
            assert request.url.params["catalog_version"] == "v1"
        return httpx.Response(200, json={
            "brand_id": "biore", "catalog_sha256": stage.get("digest", sha), "catalog_version": "v1",
            "mappings": [{**policy, "status": "confirmed", "report": report, "source_field": "测试访客"}]
            if stage["ready"] else [],
        })

    boundary = CoreBoundary("https://core.invalid", public, "biore", "daily", tmp_path / "state",
                            transport=httpx.MockTransport(core))
    monkeypatch.setattr(CoreBoundary, "from_environment", lambda: boundary)
    for k, v in {"P1_MODE": "core", "BIORE_CORE_DICTIONARY_ENABLED": "1",
                 "BIORE_CORE_DICTIONARY_REPORT": report, "BIORE_I1_DICTIONARY_BINDINGS": str(config),
                 "OPS_BUSINESS_CORE_WORKLOAD_SECRET": "synthetic-workload"}.items():
        monkeypatch.setenv(k, v)

    def runner(*args):
        assert i1_headers(["测试访客"], require_sources=True) == ["访客数"]
        stage["count"] += 1
        return _fake_pipeline(*args)

    def connect(app):
        client = TestClient(app, base_url=public)
        client.cookies.set("__Host-ops-core-session", "synthetic")
        client.cookies.set("__Host-ops-core-csrf", "abc")
        client.headers.update({"Origin": public, "X-CSRF-Token": "abc"})
        return client
    app = create_app(runner=runner)
    with connect(app) as client:
        r = client.post("/api/runs", files=[("template", _xlsx("template.xlsx")), ("page_input", _xlsx("pages.xlsx")),
                                            *[("inputs", _xlsx(f"file{i}.xlsx")) for i in range(4)]],
                        data={"report_date": "2035-01-08"}, headers={"Idempotency-Key": "test"})
        assert r.status_code == 202
        data = r.json()
        assert data["state"] == "awaiting_dictionary" and stage["count"] == 0
        job = data["job_id"]
        path = "/api/runs/" + job + "/dictionary/resume"
        stage["employee"] = "another"
        assert client.post(path).status_code == 404
        stage["employee"] = "tester"
        stage["ready"] = True
        assert client.post(path).status_code == 200
        app.state.job_manager.enqueue(lambda: None).result(timeout=5)
        result = client.get("/api/runs/" + job).json()
        assert result["state"] == "succeeded" and result["dictionary"] == {
            "report": report, "catalog_version": "v1", "catalog_sha256": sha}
        assert "synthetic-task" not in (app.state.job_manager.job_dir(job) / "job.json").read_text(encoding="utf-8")
        assert client.post(path).status_code == 200 and stage["count"] == 1
        # Simulate an interruption after a snapshot was pinned, before computation finished.
        app.state.job_manager.update_collection(job, state="queued")
    restarted = create_app(runner=runner)
    stage["history"] = True
    with connect(restarted) as client:
        assert client.get("/api/runs/" + job).json()["state"] == "awaiting_dictionary"
        stage["digest"] = "b" * 64
        paused = client.post(path).json()
        assert paused["state"] == "awaiting_dictionary" and paused["dictionary"]["catalog_sha256"] == sha
        assert stage["count"] == 1
        stage["digest"] = sha
        assert client.post(path).status_code == 200
        restarted.state.job_manager.enqueue(lambda: None).result(timeout=5)
        assert stage["count"] == 2



def test_i1_source_alias_applies_to_discovery_and_reader(tmp_path):
    from datetime import date
    from decimal import Decimal
    from openpyxl import Workbook
    from biore_daily_report.application.input_discovery import _classify_xlsx
    from biore_daily_report.application.pipeline import CONFIG_ROOT
    from biore_daily_report.application.task_dictionary import current_aliases
    from biore_daily_report.adapters.readers.core_daily_reader import read_core_daily
    import yaml
    contract = yaml.safe_load((CONFIG_ROOT / "input_contracts.yaml").read_text(encoding="utf8"))
    required = list(contract["i1_core_daily"]["required_headers"])
    date_value = date(2035, 1, 8)
    headers = ["测试支付额" if x == "支付金额" else x for x in required]
    cells = {"统计日期": date_value, "支付金额": 12.34}
    wb = Workbook()
    ws = wb.active
    ws.title = contract["i1_core_daily"]["sheet"]
    ws.append(headers)
    ws.append([cells.get(k, 1) for k in required])
    file = tmp_path / "synthetic.xlsx"
    wb.save(file)
    wb.close()
    before = file.read_bytes()
    token = current_aliases.set({"测试支付额": "支付金额"})
    try:
        assert _classify_xlsx(file, contract) == "i1_core_daily"
        assert read_core_daily(file, date_value).payment_amount == Decimal("12.34")
    finally:
        current_aliases.reset(token)
    assert file.read_bytes() == before
