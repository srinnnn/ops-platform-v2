from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json

import httpx
import pytest

from p4.core_files import FileArchiveError, ServiceFileArchive, file_scope
from p4.core_service_files import CoreServiceFileTransport


TASK = {"brand_id": "biore", "application_id": "p4-biore-review", "task_id": "test-task"}
SCOPE = file_scope(TASK)
OPERATION = "saved-operation"
NAME = "碧柔原表.xlsx"
CONTENT = b"synthetic input"
HASH = sha256(CONTENT).hexdigest()
PATH = "/api/core/v1/service-file-uploads/" + OPERATION


def response_error(status, code):
    return httpx.Response(status, json={"error": {"code": code}})


def credential(token):
    expires = datetime.now(timezone.utc) + timedelta(minutes=5)
    return httpx.Response(200, json={"access_token": token, "token_type": "Bearer",
                                     "expires_at": expires.isoformat()})


def receipt(scope=SCOPE):
    return {"scope": scope, "file_id": "original-file", "file_role": "original",
            "original_name": NAME, "size": len(CONTENT), "sha256": HASH}


def test_request_wire_format_and_refresh_keeps_operation_and_body():
    issued = []
    uploads = []
    committed = False

    def core(request):
        nonlocal committed
        if request.url.path == "/api/core/v1/service-credentials":
            assert request.method == "POST"
            assert request.headers["Authorization"] == "Bearer workload"
            assert json.loads(request.content) == SCOPE
            token = f"service-token-{len(issued) + 1}"
            issued.append(token)
            return credential(token)
        assert request.url.path == PATH
        if request.method == "GET":
            return httpx.Response(200, json=receipt()) if committed else response_error(404, "ARCHIVE_RECEIPT_NOT_FOUND")
        assert request.method == "PUT"
        assert request.content == CONTENT
        assert request.headers["Content-Type"] == "application/octet-stream"
        assert request.headers["Content-Disposition"] == "attachment; filename*=UTF-8''%E7%A2%A7%E6%9F%94%E5%8E%9F%E8%A1%A8.xlsx"
        assert request.headers["X-File-Role"] == "original"
        assert request.headers["X-File-Size"] == str(len(CONTENT))
        assert request.headers["X-File-SHA256"] == HASH
        uploads.append(request.headers["Authorization"])
        if uploads[-1] == "Bearer service-token-1":
            return response_error(401, "UNAUTHENTICATED")
        committed = True
        return httpx.Response(201, json=receipt())

    class Reader:
        def require_owner(self, task):
            assert task == TASK

        def authorized_download(self, task, file_id, **expected):
            assert task == TASK and file_id == "original-file"
            assert expected == {"expected_sha256": HASH, "expected_size": len(CONTENT), "expected_name": NAME}
            return CONTENT

    transport = CoreServiceFileTransport("https://core.example.test", lambda: "workload",
                                         http_transport=httpx.MockTransport(core))
    staged = {"role": "frozen_plan_source", "name": NAME, "operation_id": OPERATION,
              "sha256": HASH, "size": len(CONTENT)}
    try:
        archive = ServiceFileArchive(transport, Reader())
        assert archive.archive(TASK, staged, CONTENT) == "original-file"
        assert archive.archive(TASK, staged, CONTENT) == "original-file"
    finally:
        transport.close()
    assert issued == ["service-token-1", "service-token-2"]
    assert uploads == ["Bearer service-token-1", "Bearer service-token-2"]


@pytest.mark.parametrize("corrupt", [False, True])
def test_original_content_is_scoped_refreshed_and_verified(corrupt):
    issued = []

    def core(request):
        if request.method == "POST":
            assert json.loads(request.content) == SCOPE
            token = f"task-token-{len(issued)}"
            issued.append(token)
            return credential(token)
        assert request.method == "GET" and request.url.path == PATH + "/content"
        if request.headers["Authorization"] == "Bearer task-token-0":
            return response_error(401, "UNAUTHENTICATED")
        assert request.headers["Authorization"] == "Bearer task-token-1"
        return httpx.Response(200, headers={
            "Content-Type": "application/octet-stream",
            "X-File-SHA256": HASH,
        }, content=b"x" * len(CONTENT) if corrupt else CONTENT)

    transport = CoreServiceFileTransport("https://core.example.test", lambda: "workload",
                                         http_transport=httpx.MockTransport(core))
    try:
        def read():
            return transport.read_original(SCOPE, OPERATION, expected_size=len(CONTENT), expected_sha256=HASH)

        if corrupt:
            with pytest.raises(FileArchiveError, match="FILE_DOWNLOAD_INTEGRITY_MISMATCH"):
                read()
        else:
            assert read() == CONTENT
    finally:
        transport.close()
    assert issued == ["task-token-0", "task-token-1"]


@pytest.mark.parametrize(("status", "code"), [(404, "RESOURCE_NOT_FOUND"), (403, "PERMISSION_DENIED")])
def test_route_missing_or_access_denied_cannot_start_upload(status, code):
    def core(request):
        if request.method == "POST":
            return credential("task-token")
        assert request.method == "GET"
        return response_error(status, code)

    transport = CoreServiceFileTransport("https://core.example.test", lambda: "workload",
                                         http_transport=httpx.MockTransport(core))
    try:
        with pytest.raises(httpx.HTTPStatusError) as error:
            transport.receipt(SCOPE, OPERATION)
        assert error.value.response.status_code == status
    finally:
        transport.close()


def test_archive_receipt_requires_the_same_task_scope():
    def core(request):
        if request.method == "POST":
            return credential("task-token")
        return httpx.Response(200, json=receipt({**SCOPE, "task_id": "another-task"}))

    transport = CoreServiceFileTransport("https://core.example.test", lambda: "workload",
                                         http_transport=httpx.MockTransport(core))
    try:
        with pytest.raises(FileArchiveError, match="FILE_RECEIPT_SCOPE_MISMATCH"):
            transport.receipt(SCOPE, OPERATION)
    finally:
        transport.close()


def test_accepted_response_cannot_mark_service_archive_as_committed():
    def core(request):
        if request.method == "POST":
            return credential("task-token")
        return httpx.Response(202, json=receipt())

    transport = CoreServiceFileTransport("https://core.example.test", lambda: "workload",
                                         http_transport=httpx.MockTransport(core))
    try:
        with pytest.raises(FileArchiveError, match="FILE_RECEIPT_UNCOMMITTED"):
            transport.receipt(SCOPE, OPERATION)
        with pytest.raises(FileArchiveError, match="FILE_RECEIPT_UNCOMMITTED"):
            transport.upload(SCOPE, OPERATION, name=NAME, role="original", content=CONTENT, sha256=HASH)
    finally:
        transport.close()
