"""Shanghai SIT composition for the BIORE review service."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
import json
import os
import re
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from platform_task_workspace import TaskWorkspaceClient
from ..core_files import FileArchiveError, file_path, file_scope, read_bytes
from ..core_service_files import CoreServiceFileTransport
from ..file_archive import original_file_limit
from ..runtime_base import ReviewServiceConfig, create_review_service_app
from ..web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, checked_origin
from ..workspace_store import CoreWorkspaceStore, RETENTION_STATE_DETAIL_PRUNED, ReviewFileGateway
from .domain import APPLICATION_ID, BIORE_BRAND_ID, SCOPE
from .service import BioreReviewModule


_FIXED = {
    "brand_id": BIORE_BRAND_ID, "application_id": APPLICATION_ID,
    "workspace_secret_env": "OPS_P4_BIORE_WORKSPACE_SECRET",
}


def load_sit_config(env=None):
    env = os.environ if env is None else env
    if env.get("ENV_ORIGIN") != "sit":
        raise ValueError("BIORE_SIT_REQUIRED")
    cfg = json.loads(env.get("OPS_BIORE_REVIEW_CONFIG_JSON", "{}"))
    if (not isinstance(cfg, dict) or set(cfg) != set(_FIXED) | {"public_origin", "core_origin"}
            or any(cfg[k] != v for k, v in _FIXED.items())):
        raise ValueError("BIORE_SIT_CONFIG_INVALID")
    for key in ("public_origin", "core_origin"):
        origin = checked_origin(cfg[key], False)
        parsed = urlsplit(origin)
        if (parsed.username is not None or parsed.port == 0
                or not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", origin)):
            raise ValueError("BIORE_SIT_CONFIG_INVALID")
        cfg[key] = origin
    return cfg


class _SitFiles(ReviewFileGateway):
    def __init__(self, transport, config):
        super().__init__(transport)
        self.config = config

    def download_archived(self, request, task, item, *, original):
        # Core's service read endpoint serves original workbooks within the shared size limit, never reports.
        if original and item.get("operation_id") and item["size"] <= original_file_limit(file_scope(task)):
            return self.download_original(task, operation_id=item["operation_id"],
                                          expected_size=item["size"], expected_sha256=item["sha256"])
        if request.headers.get("sec-fetch-site") == "cross-site":
            raise FileArchiveError("CORE_SESSION_REQUIRED")
        session, csrf = request.cookies.get(SESSION_COOKIE), request.cookies.get(CSRF_COOKIE)
        if not session or not csrf:
            raise FileArchiveError("CORE_SESSION_REQUIRED")
        path = file_path(item["file_id"]).lstrip("/")
        with httpx.Client(
            base_url=self.config.core_origin + "/api/core/v1/", timeout=30, trust_env=False,
            follow_redirects=False, cookies={SESSION_COOKIE: session, CSRF_COOKIE: csrf},
            headers={"Origin": self.config.public_origin, CSRF_HEADER: csrf},
        ) as http:
            me = http.get("me")
            me.raise_for_status()
            if me.json().get("employee_id") != task["employee_id"]:
                raise FileArchiveError("FILE_ACTOR_MISMATCH")
            grant = http.post(
                path + "/access-authorizations",
                headers={"Idempotency-Key": uuid4().hex},
                json={"brand_id": task["brand_id"], "operation": "DOWNLOAD",
                      "reason": "碧柔活动复查档案下载" if task["application_id"] == APPLICATION_ID else "碧柔日报下载"},
            )
            grant.raise_for_status()
            ticket = grant.json()
            if ticket.get("file_id") != item["file_id"] or not ticket.get("authorization_id"):
                raise FileArchiveError("FILE_AUTHORIZATION_MISMATCH")
            with http.stream("GET", path + "/content", params={
                "brand_id": task["brand_id"], "authorization_id": ticket["authorization_id"],
            }) as response:
                content = read_bytes(response, item["size"])
        return content


def _secret(env, name):
    secret = env.get(name, "")
    if (not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret)
            or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
        raise ValueError("BIORE_SERVICE_SECRET_INVALID")
    return secret


class ReviewWorkspaceClient(TaskWorkspaceClient):
    def list(self, employee_id, cursor="0", *, idempotency_key=None):
        page = super().list(employee_id, cursor, idempotency_key=idempotency_key)
        for row in page["items"]:
            if row.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                row["summary"] = {
                    **row["summary"],
                    "retention_state": RETENTION_STATE_DETAIL_PRUNED,
                    "detail_pruned_at": row.get("detail_pruned_at"),
                }
        return page


class BioreReviewTransport(CoreServiceFileTransport):
    """Bind an authorized task before Core issues its service archive credential."""

    def bind_original(self, request, task):
        scope = file_scope(task)
        intent = self.http.post(
            "service-task-intents", json={**scope, "employee_id": task["employee_id"]},
            headers={"Authorization": "Bearer " + self.workload_bearer()},
        )
        intent.raise_for_status()
        try:
            binding = intent.json()
            if (intent.status_code != 200 or not binding["binding_id"]
                    or binding["state"] not in ("PENDING", "ACTIVE")):
                raise ValueError
        except (ValueError, KeyError, TypeError) as exc:
            raise FileArchiveError("BINDING_UNCONFIRMED") from exc
        if request.headers.get("sec-fetch-site") == "cross-site":
            raise FileArchiveError("CORE_SESSION_REQUIRED")
        session, csrf = request.cookies.get(SESSION_COOKIE), request.cookies.get(CSRF_COOKIE)
        origin = request.headers.get("origin")
        if not session or not csrf or not origin:
            raise FileArchiveError("CORE_SESSION_REQUIRED")
        with httpx.Client(
            base_url=self.http.base_url, timeout=8, trust_env=False, follow_redirects=False,
            cookies={SESSION_COOKIE: session, CSRF_COOKIE: csrf},
        ) as client:
            bound = client.put(
                "service-task-bindings/" + scope.pop("task_id"), json=scope,
                headers={"Origin": origin, CSRF_HEADER: request.headers.get(CSRF_HEADER, csrf)},
            )
        bound.raise_for_status()
        try:
            receipt = bound.json()
            if (bound.status_code != 200 or receipt["state"] != "ACTIVE"
                    or receipt["binding_id"] != binding["binding_id"]):
                raise ValueError
        except (ValueError, KeyError, TypeError) as exc:
            raise FileArchiveError("BINDING_UNCONFIRMED") from exc


def build_biore_module(*, bind_original=None):
    return BioreReviewModule(bind_original=bind_original)


def create_sit_app(env=None):
    env = os.environ if env is None else env
    cfg = load_sit_config(env)
    workspace = _secret(env, cfg["workspace_secret_env"])
    workload = _secret(env, "OPS_BUSINESS_CORE_WORKLOAD_SECRET")
    if workload == workspace:
        raise ValueError("BIORE_WORKSPACE_SECRET_REUSE")
    daily_secret = "OPS_P1_BIORE_WORKSPACE_SECRET"
    if daily_secret in env:
        from .daily.archive import DailyArchive
        from .daily.service import BioreDailyModule, SCOPE as daily_scope

        daily_workspace = _secret(env, daily_secret)
        if daily_workspace in (workload, workspace):
            raise ValueError("BIORE_WORKSPACE_SECRET_REUSE")
    http = httpx.Client(base_url=cfg["core_origin"] + "/api/core/v1/", timeout=30, trust_env=False)
    client = ReviewWorkspaceClient(http, "P4", APPLICATION_ID, BIORE_BRAND_ID, lambda: workspace)
    transport = BioreReviewTransport(cfg["core_origin"], lambda: workload)
    modules = [build_biore_module(bind_original=transport.bind_original)]
    clients = {SCOPE: client}
    if daily_secret in env:
        daily = ReviewWorkspaceClient(http, "P1", daily_scope[1], BIORE_BRAND_ID, lambda: daily_workspace)
        clients[daily_scope] = daily
        modules.append(BioreDailyModule(archive=DailyArchive(daily)))
    config = ReviewServiceConfig(cfg["public_origin"], cfg["core_origin"], frozenset(clients))
    return create_review_service_app(
        config, modules=modules, store=CoreWorkspaceStore(clients),
        files=_SitFiles(transport, config), closers=(http.close, transport.close),
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(create_sit_app(), host="0.0.0.0", port=8080, proxy_headers=False)
