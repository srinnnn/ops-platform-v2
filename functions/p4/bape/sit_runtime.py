"""Shanghai SIT composition for the BAPE review service."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from hashlib import sha256
import json
import os
import re
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from platform_task_workspace import TaskWorkspaceClient, WorkspaceError
from ..core_files import FileArchiveError, file_path, file_scope, read_bytes
from ..core_service_files import CoreServiceFileTransport
from ..file_archive import original_file_limit
from ..runtime_base import ReviewServiceConfig, create_review_service_app
from ..web_auth import CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, checked_origin
from ..workspace_store import CoreWorkspaceStore, RETENTION_STATE_DETAIL_PRUNED, ReviewFileGateway
from .domain import APPLICATION_ID, BAPE_BRAND_ID, SCOPE, SHOP_ID, STANDARD_LIMIT
from .service import BapeReviewModule


PROMO_SCOPE = (BAPE_BRAND_ID, "p3-bape-promo")
_FIXED = {
    "brand_id": BAPE_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID,
    "workspace_secret_env": "OPS_P4_BAPE_WORKSPACE_SECRET",
}


def load_sit_config(env=None):
    env = os.environ if env is None else env
    if env.get("ENV_ORIGIN") != "sit":
        raise ValueError("BAPE_SIT_REQUIRED")
    cfg = json.loads(env.get("OPS_BAPE_REVIEW_CONFIG_JSON", "{}"))
    if (not isinstance(cfg, dict) or set(cfg) != set(_FIXED) | {"public_origin", "core_origin"}
            or any(cfg[k] != v for k, v in _FIXED.items())):
        raise ValueError("BAPE_SIT_CONFIG_INVALID")
    for key in ("public_origin", "core_origin"):
        origin = checked_origin(cfg[key], False)
        parsed = urlsplit(origin)
        if (parsed.username is not None or parsed.port == 0
                or not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", origin)):
            raise ValueError("BAPE_SIT_CONFIG_INVALID")
        cfg[key] = origin
    return cfg


class _SitFiles(ReviewFileGateway):
    def __init__(self, transport, config, promo=None):
        super().__init__(transport)
        self.config = config
        self.promo = promo

    def upload_archived(self, task, item, content):
        if (task["brand_id"], task["application_id"]) == PROMO_SCOPE:
            return self.promo.archive_file(task, item, content)
        return super().upload_archived(task, item, content)

    def download_archived(self, request, task, item, *, original):
        # Core's service read endpoint serves original workbooks up to STANDARD_LIMIT, never reports.
        if original and item.get("operation_id") and item["size"] <= STANDARD_LIMIT:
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
            reason = "BAPE 促销导入包下载" if task["application_id"] == PROMO_SCOPE[1] else "BAPE 核价档案下载"
            grant = http.post(
                path + "/access-authorizations",
                headers={"Idempotency-Key": uuid4().hex},
                json={"brand_id": task["brand_id"], "operation": "DOWNLOAD", "reason": reason},
            )
            grant.raise_for_status()
            ticket = grant.json()
            if ticket.get("file_id") != item["file_id"] or not ticket.get("authorization_id"):
                raise FileArchiveError("FILE_AUTHORIZATION_MISMATCH")
            with http.stream("GET", path + "/content", params={
                "brand_id": task["brand_id"], "authorization_id": ticket["authorization_id"],
            }) as response:
                content = read_bytes(response, item["size"])
        if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
            raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
        return content


def _secret(env, name):
    secret = env.get(name, "")
    if (not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret)
            or urlsafe_b64encode(urlsafe_b64decode(secret + "=")).decode().rstrip("=") != secret):
        raise ValueError("BAPE_SERVICE_SECRET_INVALID")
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


class PromoWorkspaceClient(ReviewWorkspaceClient):
    """Core generic P3 workspaces use their own scoped credential for both files and tasks."""

    def __init__(self, http, bearer):
        # The shared constructor only knows P1 and P4. Keep this adapter fixed to one P3 scope.
        self.brand_id, self.application_id = PROMO_SCOPE
        self.http, self.bearer = http, bearer
        self.path = f"service-task-workspaces/P3/{self.application_id}/{self.brand_id}/tasks"

    def archive_file(self, task, item, content):
        path = self._task_path(task["task_id"]) + "/files/" + item["operation_id"]
        scope = dict(module_id="P3", application_id=self.application_id,
                     brand_id=self.brand_id, task_id=task["task_id"])
        if len(content) != item["size"] or sha256(content).hexdigest() != item["sha256"]:
            raise FileArchiveError("STAGED_FILE_CHANGED")
        try:
            try:
                receipt = self._request("GET", path, (200,))
            except WorkspaceError as exc:
                if (exc.status_code, exc.code) != (404, "ARCHIVE_RECEIPT_NOT_FOUND"):
                    raise
                response = self.http.put(self.path + path, content=content, follow_redirects=False, headers={
                    "Authorization": "Bearer " + self.bearer(),
                    "Content-Type": "application/octet-stream",
                    "Content-Disposition": "attachment; filename=" + item["name"],
                    "X-File-Role": item["role"], "X-File-Size": str(item["size"]), "X-File-SHA256": item["sha256"],
                })
                response.raise_for_status()
                if response.status_code not in (200, 201):
                    raise FileArchiveError("FILE_RECEIPT_UNCOMMITTED")
                try:
                    receipt = response.json()
                except ValueError as error:
                    raise FileArchiveError("FILE_RECEIPT_INVALID") from error
        except WorkspaceError as exc:
            raise FileArchiveError(exc.code) from exc
        if (not isinstance(receipt, dict) or receipt.get("scope") != scope or receipt.get("file_role") != item["role"]
                or receipt.get("original_name") != item["name"] or receipt.get("size") != item["size"]
                or receipt.get("sha256") != item["sha256"]):
            raise FileArchiveError("FILE_RECEIPT_MISMATCH")
        file_path(receipt.get("file_id"))
        return receipt["file_id"]


class BapeReviewTransport(CoreServiceFileTransport):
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

    def _read_original(self, scope, operation_id, expected_size, expected_sha256):
        if type(expected_size) is not int or not 0 < expected_size <= STANDARD_LIMIT:
            raise FileArchiveError("FILE_SIZE_LIMIT")
        if expected_size <= original_file_limit(scope):
            return super()._read_original(scope, operation_id, expected_size, expected_sha256)
        if (scope.get("brand_id"), scope.get("application_id")) != SCOPE:
            raise FileArchiveError("FILE_SIZE_LIMIT")
        path = self._operation_path(operation_id) + "/content"
        token = self._credential(scope)
        for attempt in range(2):
            with self.http.stream("GET", path, headers={"Authorization": f"Bearer {token}"}) as response:
                if response.status_code in (401, 410):
                    response.read()
                if attempt == 0 and response.status_code == 401 and self._error_code(response) == "UNAUTHENTICATED":
                    token = self._credential(scope, rejected=token)
                    continue
                response.raise_for_status()
                if (response.status_code != 200 or response.headers.get("content-type") != "application/octet-stream"
                        or response.headers.get("content-length") != str(expected_size)
                        or response.headers.get("x-file-sha256") != expected_sha256):
                    raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
                data = read_bytes(response, expected_size)
                if len(data) != expected_size or sha256(data).hexdigest() != expected_sha256:
                    raise FileArchiveError("FILE_DOWNLOAD_INTEGRITY_MISMATCH")
                return data


def create_sit_app(env=None):
    env = os.environ if env is None else env
    cfg = load_sit_config(env)
    workspace = _secret(env, cfg["workspace_secret_env"])
    workload = _secret(env, "OPS_BUSINESS_CORE_WORKLOAD_SECRET")
    if workload == workspace:
        raise ValueError("BAPE_WORKSPACE_SECRET_REUSE")
    promo_key = "OPS_P3_BAPE_WORKSPACE_SECRET"
    promo_secret = _secret(env, promo_key) if promo_key in env else None
    if promo_secret in (workspace, workload):
        raise ValueError("BAPE_WORKSPACE_SECRET_REUSE")
    scopes = {SCOPE, PROMO_SCOPE} if promo_secret else {SCOPE}
    config = ReviewServiceConfig(cfg["public_origin"], cfg["core_origin"], frozenset(scopes))
    http = httpx.Client(base_url=config.core_origin + "/api/core/v1/", timeout=30, trust_env=False)
    client = ReviewWorkspaceClient(http, "P4", APPLICATION_ID, BAPE_BRAND_ID, lambda: workspace)
    transport = BapeReviewTransport(config.core_origin, lambda: workload)
    modules = [BapeReviewModule(bind_original=transport.bind_original)]
    clients = {SCOPE: client}
    promo = None
    if promo_secret:
        # The standalone P4 image does not ship the P3 package.
        from .promo.service import BapePromoModule

        promo = PromoWorkspaceClient(http, lambda: promo_secret)
        clients[PROMO_SCOPE] = promo
        modules.append(BapePromoModule())
    return create_review_service_app(
        config, modules=modules, store=CoreWorkspaceStore(clients),
        files=_SitFiles(transport, config, promo), closers=(http.close, transport.close),
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(create_sit_app(), host="0.0.0.0", port=8080, proxy_headers=False)
