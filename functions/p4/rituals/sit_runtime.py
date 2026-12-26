"""Independent SIT entry point for Rituals price audit."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
import json
import os
import re
from urllib.parse import urlsplit

from fastapi import FastAPI
import httpx
import uvicorn

from platform_task_workspace import TaskWorkspaceClient
from ..core_service_files import CoreServiceFileTransport
from ..runtime_base import ReviewServiceConfig, create_review_service_app
from ..web_auth import checked_origin
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, CoreWorkspaceStore
from .archive import RitualsFileGateway
from .domain import APPLICATION_ID, RITUALS_BRAND_ID, SHOP_ID, validate_channel_shops
from .service import SCOPE, RitualsReviewModule


_FIXED = {
    "brand_id": RITUALS_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID,
    "workspace_secret_env": "OPS_P4_RITUALS_WORKSPACE_SECRET",
}


class _RitualsWorkspaceClient(TaskWorkspaceClient):
    def list(self, employee_id: str, cursor: str = "0", *, idempotency_key: str | None = None) -> dict:
        page = super().list(employee_id, cursor=cursor, idempotency_key=idempotency_key)
        # CoreWorkspaceStore only forwards the summary from each validated row.
        for row in page["items"]:
            if row.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                row["summary"].update(retention_state=RETENTION_STATE_DETAIL_PRUNED,
                                      detail_pruned_at=row.get("detail_pruned_at"))
        return page


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("DUPLICATE_CONFIG_KEY")
    return result


def load_sit_config(env=None) -> dict:
    env = os.environ if env is None else env
    if env.get("ENV_ORIGIN") != "sit":
        raise ValueError("SIT_ENVIRONMENT_REQUIRED")
    try:
        config = json.loads(env["OPS_RITUALS_REVIEW_CONFIG_JSON"], object_pairs_hook=_unique_object)
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("INVALID_RITUALS_CONFIG") from exc
    if (not isinstance(config, dict) or config.keys() != _FIXED.keys() | {"public_origin", "core_origin", "channel_shops"}
            or any(config[key] != value for key, value in _FIXED.items())):
        raise ValueError("INVALID_RITUALS_CONFIG")
    for key in ("public_origin", "core_origin"):
        origin = checked_origin(config[key], allow_local_http=False)
        if urlsplit(origin).port == 0 or re.search(r"[\s\\@?#]", origin):
            raise ValueError("HTTPS_ORIGIN_REQUIRED")
        config[key] = origin
    config["channel_shops"] = validate_channel_shops(config["channel_shops"])
    return config


def _secret(env, key):
    value = env.get(key)
    if (not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value)
            or urlsafe_b64encode(urlsafe_b64decode(value + "=")).decode().rstrip("=") != value):
        raise ValueError("INVALID_WORKLOAD_SECRET")
    return value


def create_sit_app(env=None) -> FastAPI:
    env = os.environ if env is None else env
    config = load_sit_config(env)
    workspace = _secret(env, config["workspace_secret_env"])
    workload = _secret(env, "OPS_BUSINESS_CORE_WORKLOAD_SECRET")
    if workspace == workload:
        raise ValueError("WORKSPACE_SECRET_REUSED")
    service = ReviewServiceConfig(public_origin=config["public_origin"], core_origin=config["core_origin"],
                                  allowed_scopes=frozenset({SCOPE}))
    http = httpx.Client(base_url=service.core_origin + "/api/core/v1/", follow_redirects=False,
                        trust_env=False, timeout=30)
    client = _RitualsWorkspaceClient(http, "P4", APPLICATION_ID, RITUALS_BRAND_ID, lambda: workspace)
    transport = CoreServiceFileTransport(service.core_origin, lambda: workload)
    return create_review_service_app(
        service, modules=(RitualsReviewModule(config["channel_shops"]),),
        store=CoreWorkspaceStore({SCOPE: client}), files=RitualsFileGateway(transport, service),
        closers=(http.close, transport.close),
    )


if __name__ == "__main__":
    uvicorn.run(create_sit_app(), host="0.0.0.0", port=8080, proxy_headers=False)
