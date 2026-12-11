"""Core file archive operations and authorized readback."""
from dataclasses import dataclass
from hashlib import sha256
import re
import hashlib
import json
from uuid import uuid4
from urllib.parse import quote, urlsplit

import httpx


class FileArchiveError(RuntimeError):
    pass


def file_path(file_id):
    if not isinstance(file_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", file_id):
        raise FileArchiveError("INVALID_CORE_FILE_ID")
    return f"/files/{file_id}"


def file_scope(task):
    return {
        "brand_id": task["brand_id"],
        "module_id": "P4",
        "application_id": task["application_id"],
        "task_id": task["task_id"],
    }


def read_bytes(response, limit):
    response.raise_for_status()
    content = bytearray()
    for chunk in response.iter_bytes(chunk_size=65536):
        if len(content) + len(chunk) > limit:
            raise FileArchiveError("FILE_SIZE_LIMIT")
        content.extend(chunk)
    return bytes(content)


@dataclass(frozen=True)
class ServiceFileReceipt:
    """A committed receipt normalized by the service transport."""

    operation_id: str
    file_id: str
    size: int
    sha256: str
    file_role: str
    original_name: str


class ServiceFileArchive:
    """Verify task-scoped Core receipts and optionally read back as an employee.

    The transport returns None only when Core cannot yet observe a receipt.
    A replay then retains the original operation ID and bytes.
    """

    def __init__(self, transport, reader=None):
        self.transport = transport
        self.reader = reader

    def require_owner(self, task):
        if self.reader is not None:
            self.reader.require_owner(task)

    def archive(self, task, item, content):
        self.require_owner(task)
        if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
            raise FileArchiveError("STAGED_FILE_CHANGED")

        scope = file_scope(task)
        operation_id = item["operation_id"]
        role = self._role(item)
        receipt = self.transport.receipt(scope, operation_id)
        if receipt is None:
            try:
                receipt = self.transport.upload(
                    scope, operation_id, name=item["name"], role=role,
                    content=content, sha256=item["sha256"],
                )
            except httpx.TransportError:
                receipt = self.transport.receipt(scope, operation_id)
                if receipt is None:
                    raise
        return self._verify_receipt(task, item, receipt, role)

    def recover(self, task, item):
        """Read an existing receipt without original bytes or a new upload."""
        self.require_owner(task)
        role = self._role(item)
        receipt = self.transport.receipt(file_scope(task), item["operation_id"])
        if receipt is None:
            return None
        return self._verify_receipt(task, item, receipt, role)

    @staticmethod
    def _role(item):
        role = {"frozen_plan_source": "original", "audit_package": "result"}.get(item["role"])
        if role is None:
            raise FileArchiveError("ARCHIVE_FILE_ROLE_INVALID")
        return role

    def _verify_receipt(self, task, item, receipt, role):
        operation_id = item["operation_id"]
        if receipt is None:
            raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")
        if (not isinstance(receipt, ServiceFileReceipt) or receipt.operation_id != operation_id
                or type(receipt.size) is not int
                or receipt.size != item["size"] or receipt.sha256 != item["sha256"]
                or receipt.file_role != role or receipt.original_name != item["name"]):
            raise FileArchiveError("FILE_RECEIPT_MISMATCH")
        file_path(receipt.file_id)
        if self.reader is not None:
            self.reader.authorized_download(
                task, receipt.file_id, expected_sha256=item["sha256"],
                expected_size=item["size"], expected_name=item["name"],
            )
        return receipt.file_id


class CoreFiles:
    def __init__(self, client):
        self.client = client

    def require_owner(self, task):
        if self.client.request("GET", "/me")["employee_id"] != task["employee_id"]:
            raise FileArchiveError("FILE_ACTOR_MISMATCH")

    def receipt(self, operation_id):
        return self.client.request("GET", f"/operations/{operation_id}")

    def authorized_download(self, task, file_id, *, expected_sha256, expected_size, expected_name=None):
        self.require_owner(task)
        path = file_path(file_id)
        metadata = self.client.request("GET", path + "/metadata", params={"brand_id": task["brand_id"]})
        expected = {**file_scope(task), "file_id": file_id, "size": expected_size, "sha256": expected_sha256}
        if expected_name is not None:
            expected["original_name"] = expected_name
        if any(metadata.get(key) != value for key, value in expected.items()):
            raise FileArchiveError("FILE_METADATA_MISMATCH")
        ticket = self.client.request(
            "POST", path + "/access-authorizations",
            headers={"Idempotency-Key": uuid4().hex},
            json={"brand_id": task["brand_id"], "operation": "DOWNLOAD", "reason": "P4 task archive verification"},
        )
        with self.client.http.stream("GET", path + "/content", params={
            "brand_id": task["brand_id"], "authorization_id": ticket["authorization_id"],
        }) as response:
            content = read_bytes(response, expected_size)
        if len(content) != expected_size or sha256(content).hexdigest() != expected_sha256:
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
        return content

    def archive(self, task, item, content):
        self.require_owner(task)
        if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
            raise FileArchiveError("STAGED_FILE_CHANGED")
        operation_id = item["operation_id"]
        try:
            receipt = self.receipt(operation_id)
        except httpx.HTTPStatusError as error:
            if error.response.status_code != 404:
                raise
            try:
                code = error.response.json()["error"]["code"]
            except (ValueError, KeyError, TypeError):
                raise FileArchiveError("CORE_RECEIPT_ENDPOINT_UNAVAILABLE") from error
            if code != "RESOURCE_NOT_FOUND":
                raise FileArchiveError("CORE_RECEIPT_ENDPOINT_UNAVAILABLE") from error
            try:
                self.client.request(
                    "POST", "/files", data=file_scope(task),
                    headers={"Operation-Id": operation_id, "Idempotency-Key": item["upload_key"]},
                    files={"file": (quote(item["name"], safe=""), content, item["mime"])},
                )
            except httpx.TransportError:
                # The upload might have committed before the response was lost.
                pass
            except httpx.HTTPStatusError as upload_error:
                if upload_error.response.status_code < 500 and upload_error.response.status_code != 409:
                    raise
            receipt = self.receipt(operation_id)

        if receipt.get("operation_id") != operation_id or receipt.get("operation_type") != "file.upload":
            raise FileArchiveError("FILE_RECEIPT_MISMATCH")
        if receipt.get("state") == "NOT_APPLIED":
            raise FileArchiveError("FILE_OPERATION_NOT_APPLIED")
        if receipt.get("state") != "COMMITTED":
            raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")
        ref = receipt.get("result_ref") or {}
        if ref.get("type") != "file":
            raise FileArchiveError("FILE_RECEIPT_REFERENCE_UNAVAILABLE")
        file_id = ref.get("id")
        self.authorized_download(task, file_id, expected_sha256=item["sha256"], expected_size=item["size"],
                                 expected_name=item.get("name"))
        ack = self.client.request("PUT", f"/operations/{operation_id}/acknowledgement", json={"mode": "OBJECT_VERIFIED"})
        if (ack.get("operation_id"), ack.get("acknowledgement_state"), ack.get("acknowledgement_mode")) != (
            operation_id, "ACKNOWLEDGED", "OBJECT_VERIFIED",
        ):
            raise FileArchiveError("FILE_ACKNOWLEDGEMENT_UNCONFIRMED")
        return file_id


# Shared wire primitives; no application, database or local calculation imports.
APP = "p4-biore-review"
BRAND = "f394db42f21dc0b14546113c6bad3224"


def canonical(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode()


def digest(value): return hashlib.sha256(canonical(value)).hexdigest()


def _id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", value):
        raise ValueError("INVALID_WEB_TASK_ID")
    return value


def _json(response):
    response.raise_for_status()
    return response.json()


def https_origin(value):
    p = urlsplit(value)
    if (
        p.scheme != "https"
        or not p.hostname
        or p.username
        or p.password
        or p.path not in ("", "/")
        or p.query
        or p.fragment
    ):
        raise ValueError("HTTPS_ORIGIN_REQUIRED")
    return value.rstrip("/")
