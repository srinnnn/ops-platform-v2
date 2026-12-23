"""Read a completed, employee-owned Core source collection for merge preview."""
import json
import re
from datetime import datetime, timezone
from urllib.parse import urlencode

from .auth import SESSION_COOKIE, _cookie
from .clearance_workbook import core_read
from .validation import PreviewError, fields

_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")


def collection_preview_input(payload, brand_id, employee_id, environ, authorizer):
    fields(payload, "request", ("mode", "gender", "category_date", "source_collection_id"))
    collection = payload["source_collection_id"]
    if payload["mode"] != "merge" or not isinstance(collection, str) or not _ID.fullmatch(collection):
        raise PreviewError("INVALID_SOURCE_COLLECTION", "source_collection_id")
    if not hasattr(authorizer, "core_origin") or not callable(getattr(authorizer, "open_request", None)):
        raise PreviewError("CLEARANCE_SOURCE_UNAVAILABLE", status=503)
    cookie = _cookie(environ.get("HTTP_COOKIE", ""), SESSION_COOKIE)
    if not cookie:
        raise PreviewError("UNAUTHENTICATED", status=401)
    path = "/api/core/v1/me/clearance-source-collections/" + collection + "?" + urlencode({"brand_id": brand_id})
    try:
        row = json.loads(core_read(authorizer, cookie, path, 2 * 1024 * 1024 + 4096))
    except (ValueError, UnicodeDecodeError) as exc:
        raise PreviewError("CLEARANCE_SOURCE_UNAVAILABLE", status=503) from exc
    if not isinstance(row, dict):
        raise PreviewError("CLEARANCE_SOURCE_UNAVAILABLE", status=503)
    try:
        expires = datetime.fromisoformat(row["expires_at"].replace("Z", "+00:00"))
        if expires.tzinfo is None or expires <= datetime.now(timezone.utc):
            raise ValueError("expired")
    except (KeyError, AttributeError, TypeError, ValueError) as exc:
        raise PreviewError("CLEARANCE_SOURCE_EXPIRED", status=409) from exc
    if (row.get("collection_id") != collection or row.get("employee_id") != employee_id
            or row.get("brand_id") != brand_id or row.get("state") != "COMPLETED"
            or row.get("gender") != payload["gender"] or row.get("category_date") != payload["category_date"]
            or not isinstance(row.get("shop_id"), str) or not _ID.fullmatch(row["shop_id"])
            or not isinstance(row.get("resource_id"), str) or not _ID.fullmatch(row["resource_id"])
            or type(row.get("resource_generation")) is not int or not 1 <= row["resource_generation"] <= 9007199254740991
            or not isinstance(row.get("snapshot"), dict)):
        raise PreviewError("CLEARANCE_SOURCE_SCOPE_MISMATCH", status=409)
    scope = {"shop_id": row["shop_id"], "resource_id": row["resource_id"],
             "resource_generation": row["resource_generation"]}
    prepared = {key: payload[key] for key in ("mode", "gender", "category_date")}
    prepared["snapshot"] = row["snapshot"]
    return prepared, {"collection_id": collection, "execution_scope": scope}
