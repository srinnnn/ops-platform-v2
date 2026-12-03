import hashlib
from copy import deepcopy
from types import SimpleNamespace
from urllib.parse import unquote

import httpx
import pytest
from fastapi.testclient import TestClient

from p1_platform.boundary import CoreBoundary, SESSION_COOKIE, CSRF_COOKIE
from p1_platform.workspace import DailyWorkspaces
from platform_task_workspace import WorkspaceError
from biore_daily_report.core.models import RunStatus
from biore_daily_report.web.app import _record_payload, _save_upload
from biore_daily_report.web.core_daily import create_core_daily_app


class MockWorkspace:
    brand_id = "biore"
    application_id = "p1-biore-daily-report"

    http = httpx.Client()

    @staticmethod
    def bearer():
        return "A" * 43

    def __init__(self):
        self.documents = {}

    def create(self, task_id, employee_id, idempotency_key, request_sha256, payload, summary):
        for doc in self.documents.values():
            if doc["employee_id"] == employee_id and doc["idempotency_key"] == idempotency_key:
                if doc["request_sha256"] != request_sha256:
                    raise WorkspaceError(409, "TASK_WORKSPACE_IDEMPOTENCY_CONFLICT")
                return deepcopy(doc)
        self.documents[task_id] = dict(task_id=task_id, employee_id=employee_id,
                                       idempotency_key=idempotency_key, request_sha256=request_sha256,
                                       payload=deepcopy(payload), summary=summary, revision=1)
        return self.get(task_id)

    def get(self, task_id):
        if task_id not in self.documents:
            raise WorkspaceError(404, "TASK_WORKSPACE_NOT_FOUND")
        return deepcopy(self.documents[task_id])

    def list(self, employee_id, cursor="0", *, idempotency_key=None):
        return {"items": [doc for doc in self.documents.values() if doc["employee_id"] == employee_id],
                "next_cursor": None}

    def replace(self, task_id, expected_revision, payload, summary):
        doc = self.documents[task_id]
        if doc["revision"] != expected_revision:
            raise WorkspaceError(409, "TASK_WORKSPACE_REVISION_CONFLICT")
        doc.update(payload=deepcopy(payload), summary=summary, revision=expected_revision + 1)
        return deepcopy(doc)


class MockFiles:
    def __init__(self, lose_response_for, lose_before_commit):
        self.commits = {}
        self.files = {}
        self.lose_response_for = lose_response_for
        self.lose_before_commit = lose_before_commit

    def response(self, request):
        path = request.url.path.removeprefix("/api/core/v1")
        tail = path.split("/")
        if path.startswith("/service-task-workspaces"):
            assert tail[2:6] == ["P1", "p1-biore-daily-report", "biore", "tasks"]
            assert tail[7] == "files"
            assert request.headers["authorization"] == "Bearer " + "A" * 43
            assert "cookie" not in request.headers
            task_id, operation_id = tail[6], tail[8]
            file_id = self.commits.get(operation_id)
            if request.method == "GET":
                if file_id is None:
                    return httpx.Response(404, json={"error": {"code": "ARCHIVE_RECEIPT_NOT_FOUND"}})
                data, row = self.files[file_id]
                if tail[-1] == "content":
                    assert row["file_role"] == "original"
                    return httpx.Response(200, content=data, headers={
                        "Content-Type": "application/octet-stream",
                        "X-File-SHA256": row["sha256"],
                    })
                return httpx.Response(200, json=row)
            assert request.method == "PUT" and file_id is None
            content = request.content
            digest = hashlib.sha256(content).hexdigest()
            assert request.headers["content-type"] == "application/octet-stream"
            assert request.headers["x-file-size"] == str(len(content))
            assert request.headers["x-file-sha256"] == digest
            filename = unquote(request.headers["content-disposition"].split("''", 1)[-1])
            if filename == self.lose_response_for and self.lose_before_commit:
                self.lose_response_for = None
                raise httpx.ReadTimeout("request lost before commit")
            fid = f"file-{len(self.files)}"
            receipt = {
                "scope": {"module_id": "P1", "application_id": "p1-biore-daily-report",
                          "brand_id": "biore", "task_id": task_id},
                "file_id": fid, "original_name": filename, "sha256": digest,
                "size": len(content), "file_role": request.headers["x-file-role"],
            }
            self.commits[operation_id] = fid
            self.files[fid] = content, receipt
            if filename == self.lose_response_for:
                self.lose_response_for = None
                raise httpx.ReadTimeout("response lost after commit")
            return httpx.Response(201, json=receipt)

        employee = next(c.split("=", 1)[1] for c in request.headers["cookie"].split("; ")
                        if c.startswith(SESSION_COOKIE + "="))
        if path == "/me":
            return httpx.Response(200, json={"employee_id": employee})
        if path == "/me/permissions":
            return httpx.Response(200, json={"employee_id": employee, "brand_id": "biore", "permissions": [
                {"module_id": "P1", "application_id": "p1-biore-daily-report", "action": action}
                for action in ("view", "execute")
            ]})
        if tail[-1] == "access-authorizations":
            return httpx.Response(201, json={"authorization_id": "authorized", "file_id": tail[-2]})
        if tail[-1] == "content":
            assert request.url.params["authorization_id"] == "authorized"
            return httpx.Response(200, content=self.files[tail[-2]][0])
        raise AssertionError(path)


@pytest.mark.parametrize(("lose_response_for", "lose_before_commit"), [
    ("report.xlsx", False), ("input_4.xlsx", False), ("manifest.json", True),
])
def test_core_resume_with_new_scratch_and_authorized_download(
    tmp_path, monkeypatch, lose_response_for, lose_before_commit,
):
    monkeypatch.setenv("BIORE_CORE_DICTIONARY_ENABLED", "0")
    backing, files, pipeline_calls = MockWorkspace(), MockFiles(lose_response_for, lose_before_commit), []
    workspace = DailyWorkspaces(backing)

    def run(report_date, template, input_dir, output, page):
        pipeline_calls.append(report_date)
        assert template.read_bytes() == b"template"
        assert len(list(input_dir.iterdir())) == 4
        assert page.read_bytes() == b"{}"
        output.mkdir()
        result_paths = [output / name for name in ("exceptions.xlsx", "manifest.json", "report.xlsx")]
        for path in result_paths:
            path.write_bytes(f"{path.name}:{len(pipeline_calls)}".encode())
        return SimpleNamespace(exception_path=result_paths[0], manifest_path=result_paths[1],
                               report_path=result_paths[2], status=RunStatus.COMPLETED, issues=[])

    def client(root, employee="operator"):
        boundary = CoreBoundary("https://core.example.test", "https://portal.example.test", "biore",
                                "p1-biore-daily-report", root, transport=httpx.MockTransport(files.response),
                                workspace=workspace)
        app = create_core_daily_app(boundary, run, _save_upload, _record_payload)
        return TestClient(app, cookies={SESSION_COOKIE: employee, CSRF_COOKIE: "csrf"},
                          headers={"Origin": "https://portal.example.test", "X-CSRF-Token": "csrf"})

    def submit(client, datestr="2026-11-20"):
        return client.post("/api/runs", headers={"Idempotency-Key": "same-intent"},
                           data={"report_date": datestr}, files=[
                               ("template", ("template.xlsx", b"template")),
                               ("page_input", ("source.json", b"{}")),
                               *(("inputs", ("data.xlsx", bytes([n]))) for n in range(4)),
                           ])

    first = client(tmp_path / "old")
    created = submit(first)
    if lose_response_for != "input_4.xlsx":
        assert created.status_code == 202, created.json()
        task_id = created.json()["job_id"]
        assert first.get(f"/api/runs/{task_id}").json()["state"] == "awaiting_resume"
        assert len(pipeline_calls) == 1
        assert len(files.commits) == (7 if lose_before_commit else 9)
    else:
        assert created.status_code == 503
        task_id = first.get("/api/runs").json()[0]["job_id"]
        assert first.get(f"/api/runs/{task_id}").json()["state"] == "awaiting_inputs"
        assert len(pipeline_calls) == 0 and len(files.commits) == 6

    second = client(tmp_path / "new")
    assert second.get("/api/runs").json()[0]["job_id"] == task_id
    assert second.post(f"/api/runs/{task_id}/resume").status_code == 202
    complete = second.get(f"/api/runs/{task_id}").json()
    assert complete["state"] == "succeeded"
    projection = backing.documents[task_id]["summary"]
    assert (projection["task_id"], projection["application_id"], projection["brand_id"]) == (task_id, "p1-biore-daily-report", "biore")
    assert projection["timing"] == complete["timing"] and projection["deliveryFinishedAt"]
    assert bool(projection["executionFinishedAt"]) == (complete["timing"]["executionMs"] is not None)
    assert complete["timing"]["deliveryMs"] >= 0
    if len(pipeline_calls) == 1:
        assert complete["timing"]["executionMs"] >= 0
    else:
        assert complete["timing"]["executionMs"] is None
    assert submit(second).json()["job_id"] == task_id
    assert submit(second, "2026-11-21").status_code == 409
    assert len(pipeline_calls) == (2 if lose_before_commit else 1) and len(files.commits) == 9
    assert backing.documents[task_id]["payload"]["work"]["audit.report-completed"]["state"] == "WAITING_FOR_DELEGATION"
    assert second.post(f"/api/runs/{task_id}/files/report/access-authorizations").status_code == 200
    downloaded = second.get(f"/api/runs/{task_id}/files/report?authorization_id=authorized")
    assert downloaded.status_code == 200
    assert downloaded.content == (b"report.xlsx:2" if lose_before_commit else b"report.xlsx:1")
    assert (b"exceptions.xlsx:1" in {item[0] for item in files.files.values()})
    assert client(tmp_path / "other", "other").get(f"/api/runs/{task_id}").status_code == 404
    assert second.get(f"/api/runs/{task_id}", headers={
        "X-P1-Brand-Id": "otro", "X-P1-Application-Id": "p1-biore-daily-report"
    }).status_code == 404
    assert not list(tmp_path.rglob("*.sqlite*"))
