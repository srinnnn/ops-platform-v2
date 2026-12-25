"""HTTP transport for Core's task-scoped service file archive contract."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import os
import re
from threading import Lock
from urllib.parse import quote, urlsplit

import httpx

from .core_files import FileArchiveError, ServiceFileReceipt, read_bytes
from .file_archive import original_file_limit

FILE_RETENTION_EXPIRED_CODE = "FILE_RETENTION_EXPIRED"


def configured_workload_secret(name, error_code):
    secret = os.environ.get(name, "")
    if (not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret)
            or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
        raise FileArchiveError(error_code)
    return secret


class CoreServiceFileTransport:
    def __init__(self, origin, workload_bearer, *, local_synthetic=False, http_transport=None, transport=None):
        parsed = urlsplit(origin)
        scheme_allowed = parsed.scheme == "https" or (
            local_synthetic and parsed.scheme == "http" and parsed.hostname == "127.0.0.1"
        )
        if (not scheme_allowed or not parsed.hostname or parsed.path not in ("", "/")
                or parsed.username is not None or parsed.password is not None
                or parsed.query or parsed.fragment):
            raise ValueError("CORE_SERVICE_HTTPS_ORIGIN_REQUIRED")
        self.http = httpx.Client(
            base_url=origin.rstrip("/") + "/api/core/v1/",
            timeout=30, follow_redirects=False, trust_env=False,
            transport=http_transport if http_transport is not None else transport,
        )
        self.workload_bearer = workload_bearer
        self.local_synthetic = local_synthetic
        self._lock = Lock()
        self._cached_credential = None

    def close(self):
        self.http.close()

    def _credential(self, scope, *, rejected=None):
        with self._lock:
            cached = self._cached_credential
            now = datetime.now(timezone.utc)
            if cached and cached[0] == scope and cached[1] != rejected and cached[2] > now + timedelta(seconds=10):
                return cached[1]
            bearer = self.workload_bearer()
            if not self._valid_bearer(bearer, 8192):
                raise FileArchiveError("CORE_WORKLOAD_CREDENTIAL_UNAVAILABLE")
            response = self.http.post("service-credentials", json=scope,
                                      headers={"Authorization": f"Bearer {bearer}"})
            response.raise_for_status()
            try:
                data = response.json()
                token = data["access_token"]
                expires = datetime.fromisoformat(data["expires_at"])
                if (data["token_type"] != "Bearer" or not self._valid_bearer(token, 4096)
                        or expires.tzinfo is None or expires <= datetime.now(timezone.utc)):
                    raise ValueError("Invalid service credential")
            except (KeyError, TypeError, ValueError) as error:
                raise FileArchiveError("CORE_SERVICE_CREDENTIAL_INVALID") from error
            self._cached_credential = (dict(scope), token, expires)
            return token

    @staticmethod
    def _valid_bearer(value, limit):
        return isinstance(value, str) and len(value) <= limit and bool(
            re.fullmatch(r"[!-~]+", value) and "," not in value
        )

    @staticmethod
    def _error_code(response):
        try:
            return response.json()["error"]["code"]
        except (ValueError, KeyError, TypeError):
            return None

    @staticmethod
    def _operation_path(operation_id):
        if not isinstance(operation_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", operation_id):
            raise FileArchiveError("INVALID_CORE_OPERATION_ID")
        return f"service-file-uploads/{operation_id}"

    def _task_request(self, method, path, scope, *, headers=None, **body):
        token = self._credential(scope)
        fields = dict(headers or {})
        fields["Authorization"] = f"Bearer {token}"
        response = self.http.request(method, path, headers=fields, **body)
        if response.status_code == 401 and self._error_code(response) == "UNAUTHENTICATED":
            # A credential may expire between obtaining it and sending the request.
            fields["Authorization"] = f"Bearer {self._credential(scope, rejected=token)}"
            response = self.http.request(method, path, headers=fields, **body)
        return response

    def read_original(self, scope, operation_id, *, expected_size, expected_sha256):
        try:
            return self._read_original(scope, operation_id, expected_size, expected_sha256)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 410 and self._error_code(exc.response) == FILE_RETENTION_EXPIRED_CODE:
                raise FileArchiveError(FILE_RETENTION_EXPIRED_CODE) from exc
            raise

    def _read_original(self, scope, operation_id, expected_size, expected_sha256):
        path = self._operation_path(operation_id) + "/content"
        if type(expected_size) is not int or not 0 < expected_size <= original_file_limit(scope):
            raise FileArchiveError("FILE_SIZE_LIMIT")
        token = self._credential(scope)
        for attempt in range(2):
            with self.http.stream("GET", path, headers={"Authorization": f"Bearer {token}"}) as response:
                if response.status_code == 410:
                    response.read()
                if attempt == 0 and response.status_code == 401:
                    response.read()
                    if self._error_code(response) == "UNAUTHENTICATED":
                        token = self._credential(scope, rejected=token)
                        continue
                response.raise_for_status()
                if (
                    response.status_code != 200
                    or response.headers.get("content-type") != "application/octet-stream"
                    or response.headers.get("content-length") != str(expected_size)
                    or response.headers.get("x-file-sha256") != expected_sha256
                ):
                    raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
                content = read_bytes(response, expected_size)
                if len(content) != expected_size or sha256(content).hexdigest() != expected_sha256:
                    raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
                return content

    @staticmethod
    def _receipt(response, scope, operation_id, *, accepted_status):
        response.raise_for_status()
        if response.status_code not in accepted_status:
            raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")
        try:
            data = response.json()
            if data["scope"] != scope:
                raise FileArchiveError("FILE_RECEIPT_SCOPE_MISMATCH")
            return ServiceFileReceipt(
                operation_id, data["file_id"], data["size"], data["sha256"],
                data["file_role"], data["original_name"],
            )
        except (ValueError, KeyError, TypeError) as error:
            raise FileArchiveError("FILE_RECEIPT_INVALID") from error

    def receipt(self, scope, operation_id):
        response = self._task_request("GET", self._operation_path(operation_id), scope)
        if response.status_code == 404 and self._error_code(response) == "ARCHIVE_RECEIPT_NOT_FOUND":
            # This only permits replay with the same ID. A previous PUT may still be running.
            return None
        return self._receipt(response, scope, operation_id, accepted_status=(200,))

    def upload(self, scope, operation_id, *, name, role, content, sha256):
        response = self._task_request("PUT", self._operation_path(operation_id), scope, content=content, headers={
            "Content-Type": "application/octet-stream",
            "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe=""),
            "X-File-Role": role,
            "X-File-Size": str(len(content)),
            "X-File-SHA256": sha256,
        })
        return self._receipt(response, scope, operation_id, accepted_status=(200, 201))

    def certify_review_stop(self, scope, proof):
        task_id = scope["task_id"]
        if not isinstance(task_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", task_id):
            raise FileArchiveError("INVALID_CORE_REVIEW_TASK_ID")
        response = self._task_request("POST", f"service-review-closures/{task_id}", scope, json=proof)
        response.raise_for_status()
        expected = {"task_id": task_id, "execution_id": proof["execution_id"], "proof_sha256": proof["proof_sha256"]}
        try:
            committed = response.status_code == 200 and response.json() == expected
        except ValueError:
            committed = False
        if not committed:
            raise FileArchiveError("STOP_PROOF_RECEIPT_MISMATCH")
        return expected
