import json

import httpx
import pytest

from platform_task_workspace import TaskWorkspaceClient, WorkspaceError


BASE = "https://core.example.invalid/api/core/v1/"
PATH = "/api/core/v1/service-task-workspaces/P4/p4-anf-hco-review/anf/tasks"
ROW = {
    "task_id": "task-original",
    "employee_id": "employee",
    "idempotency_key": "stable-key",
    "request_sha256": "a" * 64,
    "revision": 1,
    "payload": {"task": {"phase": "queued"}},
    "summary": {"phase": "queued"},
}


def test_scoped_workspace_uses_original_id_and_cas():
    def handle(request):
        assert request.headers["authorization"] == "Bearer fixture_workspace"
        assert request.url.path == PATH + ("/task-original" if request.method == "PUT" else "")
        if request.method == "POST":
            assert json.loads(request.content)["task_id"] == "task-new-retry"
            return httpx.Response(200, json=ROW)
        if request.method == "GET":
            assert dict(request.url.params) == {
                "employee_id": "employee", "idempotency_key": "stable-key", "cursor": "0",
            }
            summary = {key: value for key, value in ROW.items() if key != "payload"}
            return httpx.Response(200, json={"items": [summary], "next_cursor": None})
        body = json.loads(request.content)
        assert body == {"expected_revision": 1, "payload": {"task": {"phase": "ready"}},
                        "summary": {"phase": "ready"}}
        return httpx.Response(200, json={**ROW, "revision": 2, "payload": body["payload"],
                                        "summary": body["summary"]})

    with httpx.Client(base_url=BASE, transport=httpx.MockTransport(handle)) as http:
        client = TaskWorkspaceClient(http, "P4", "p4-anf-hco-review", "anf", lambda: "fixture_workspace")
        result = client.create("task-new-retry", "employee", "stable-key", "a" * 64,
                               ROW["payload"], ROW["summary"])
        assert result["task_id"] == "task-original"
        listed = client.list("employee", idempotency_key="stable-key")
        assert listed["items"][0]["task_id"] == "task-original"
        assert client.replace(result["task_id"], 1, {"task": {"phase": "ready"}},
                              {"phase": "ready"})["revision"] == 2


@pytest.mark.parametrize(
    ("status", "body", "error"),
    [
        (403, {"error": {"code": "PERMISSION_DENIED"}}, (403, "PERMISSION_DENIED")),
        (409, {"error": {"code": "TASK_WORKSPACE_REVISION_CONFLICT"}},
         (409, "TASK_WORKSPACE_REVISION_CONFLICT")),
        (200, {**ROW, "task_id": "different"}, (503, "TASK_WORKSPACE_RESPONSE_INVALID")),
        (200, {**ROW, "task_id": None}, (503, "TASK_WORKSPACE_RESPONSE_INVALID")),
    ],
)
def test_mismatched_or_rejected_workspace_is_not_returned(status, body, error):
    with httpx.Client(base_url=BASE, transport=httpx.MockTransport(
        lambda request: httpx.Response(status, json=body),
    )) as http:
        client = TaskWorkspaceClient(http, "P4", "p4-anf-hco-review", "anf", lambda: "fixture_workspace")
        with pytest.raises(WorkspaceError) as rejected:
            client.get("task-original")
        assert (rejected.value.status_code, rejected.value.code) == error
