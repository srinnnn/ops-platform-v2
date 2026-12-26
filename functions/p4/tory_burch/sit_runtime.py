"""Shanghai SIT, using Core's P1 workspace-scoped NAS endpoints."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from hashlib import sha256
import json
import os
import re
from urllib.parse import quote, urlsplit
from uuid import uuid4

import httpx

from platform_task_workspace import TaskWorkspaceClient
from ..core_files import FileArchiveError, file_path, read_bytes
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewServiceConfig, create_review_service_app
from ..web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, checked_origin
from ..workspace_store import CoreWorkspaceStore, RETENTION_STATE_DETAIL_PRUNED
from .inputs import unique
from .service import APPLICATION_ID, ToryBurchWeeklyModule

PROFILE = "tory-burch-weekly-shanghai-sit"
SECRET_ENV = "OPS_P1_TORY_BURCH_WORKSPACE_SECRET"


def load_sit_config(env=None):
    env = os.environ if env is None else env
    if env.get("ENV_ORIGIN") != "sit" or env.get("OPS_P4_CONTAINER_PROFILE", PROFILE) != PROFILE:
        raise ValueError("WEEKLY_SIT_REQUIRED")
    cfg = json.loads(env.get("OPS_TORY_BURCH_WEEKLY_CONFIG_JSON", "{}"), object_pairs_hook=unique)
    required = {"brand_id", "public_origin", "core_origin"}
    if (not isinstance(cfg, dict) or not required <= set(cfg) <= required | {"application_id", "workspace_secret_env"}
            or cfg.get("application_id", APPLICATION_ID) != APPLICATION_ID
            or cfg.get("workspace_secret_env", SECRET_ENV) != SECRET_ENV
            or not isinstance(cfg["brand_id"], str) or not re.fullmatch("[a-f0-9]{32}", cfg["brand_id"])):
        raise ValueError("WEEKLY_CONFIG_INVALID")
    for key in ("public_origin", "core_origin"):
        origin = checked_origin(cfg[key], False)
        if not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", origin) or urlsplit(origin).port == 0:
            raise ValueError("WEEKLY_CONFIG_INVALID")
        cfg[key] = origin
    return cfg


class WeeklyWorkspaceClient(TaskWorkspaceClient):
    def list(self, employee_id, cursor="0", *, idempotency_key=None):
        page = super().list(employee_id, cursor, idempotency_key=idempotency_key)
        for row in page["items"]:
            if row.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                row["summary"].update(retention_state=RETENTION_STATE_DETAIL_PRUNED,
                                      detail_pruned_at=row.get("detail_pruned_at"))
        return page


def checked(response):
    if response.status_code == 410:
        response.read()
        raise FileArchiveError(FILE_RETENTION_EXPIRED_CODE)
    response.raise_for_status()
    return response


class WeeklyFiles:
    """Core derives the actor from the workspace. Reports require an employee download grant."""

    def __init__(self, client, config):
        self.client = client
        self.config = config

    def path(self, task, operation_id):
        if ((task["brand_id"], task["application_id"]) != (self.client.brand_id, APPLICATION_ID)
                or not re.fullmatch("[a-zA-Z0-9_-]{1,128}", operation_id)):
            raise FileArchiveError("FILE_SCOPE_MISMATCH")
        return self.client.path + self.client._task_path(task["task_id"]) + "/files/" + operation_id

    def headers(self):
        return {"Authorization": "Bearer " + self.client.bearer()}

    @staticmethod
    def verify(task, item, response):
        checked(response)
        try:
            row = response.json()
            scope = {"module_id": "P1", "application_id": APPLICATION_ID,
                     "brand_id": task["brand_id"], "task_id": task["task_id"]}
            expected = {"original_name": item["name"], "size": item["size"], "sha256": item["sha256"],
                        "file_role": item["role"]}
            if (response.status_code not in (200, 201) or type(row["size"]) is not int
                    or any(row["scope"][k] != v for k, v in scope.items())
                    or any(row[k] != v for k, v in expected.items())):
                raise ValueError
            file_path(row["file_id"])
            return row["file_id"]
        except (ValueError, KeyError, TypeError) as exc:
            raise FileArchiveError("FILE_RECEIPT_MISMATCH") from exc

    def recover_receipt(self, task, item):
        response = self.client.http.get(self.path(task, item["operation_id"]), headers=self.headers())
        return self.verify(task, item, response)

    def upload_archived(self, task, item, content):
        headers = {**self.headers(), "Content-Type": "application/octet-stream",
                   "Content-Disposition": "attachment; filename*=UTF-8''" + quote(item["name"], safe=""),
                   "X-File-Role": item["role"],
                   "X-File-Size": str(item["size"]), "X-File-SHA256": item["sha256"]}
        path = self.path(task, item["operation_id"])
        try:
            response = self.client.http.put(path, headers=headers, content=content)
        except httpx.TransportError:
            return self.recover_receipt(task, item)
        return self.verify(task, item, response)

    def download_original(self, task, *, operation_id, expected_size, expected_sha256):
        with self.client.http.stream("GET", self.path(task, operation_id) + "/content",
                                     headers=self.headers()) as response:
            data = read_bytes(checked(response), expected_size)
            if (response.status_code != 200 or response.headers.get("x-file-sha256") != expected_sha256
                    or len(data) != expected_size or sha256(data).hexdigest() != expected_sha256):
                raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
            return data

    def download_archived(self, request, task, item):
        session, csrf = request.cookies.get(SESSION_COOKIE), request.cookies.get(CSRF_COOKIE)
        if not session or not csrf or request.headers.get("sec-fetch-site") == "cross-site":
            raise FileArchiveError("CORE_SESSION_REQUIRED")
        path = file_path(item["file_id"]).lstrip("/")
        with httpx.Client(base_url=self.client.http.base_url, timeout=30, trust_env=False, follow_redirects=False,
                          cookies={SESSION_COOKIE: session, CSRF_COOKIE: csrf},
                          headers={"Origin": self.config.public_origin, CSRF_HEADER: csrf}) as http:
            if checked(http.get("me")).json().get("employee_id") != task["employee_id"]:
                raise FileArchiveError("FILE_ACTOR_MISMATCH")
            grant = checked(http.post(path + "/access-authorizations", headers={"Idempotency-Key": uuid4().hex},
                                      json={"brand_id": task["brand_id"], "operation": "DOWNLOAD",
                                            "reason": "渠道周报下载"})).json()
            if grant.get("file_id") != item["file_id"] or not grant.get("authorization_id"):
                raise FileArchiveError("FILE_AUTHORIZATION_MISMATCH")
            with http.stream("GET", path + "/content", params={
                "brand_id": task["brand_id"], "authorization_id": grant["authorization_id"],
            }) as response:
                return read_bytes(checked(response), item["size"])


def create_sit_app(env=None):
    env = os.environ if env is None else env
    cfg = load_sit_config(env)
    secret = env.get(SECRET_ENV, "")
    if (not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret)
            or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
        raise ValueError("WEEKLY_WORKSPACE_SECRET_INVALID")
    scope = cfg["brand_id"], APPLICATION_ID
    config = ReviewServiceConfig(cfg["public_origin"], cfg["core_origin"], frozenset({scope}))
    http = httpx.Client(base_url=config.core_origin + "/api/core/v1/", timeout=30, trust_env=False)
    client = WeeklyWorkspaceClient(http, "P1", APPLICATION_ID, cfg["brand_id"], lambda: secret)
    return create_review_service_app(
        config, modules=[ToryBurchWeeklyModule(cfg["brand_id"])], store=CoreWorkspaceStore({scope: client}),
        files=WeeklyFiles(client, config), closers=(http.close,),
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(create_sit_app(), host="0.0.0.0", port=8080, proxy_headers=False)
