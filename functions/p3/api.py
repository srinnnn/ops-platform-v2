"""Stateless, read-only P3 preview HTTP entry."""

import json
import os
from dataclasses import dataclass
from hashlib import sha256
from http import HTTPStatus
from typing import Callable

from .auth import CoreEmployeeAuthorizer, EMPLOYEE_ID, PROMOTION_APPS
from .promotion_workspace import promotion_workspace
from .price_preview import price_preview
from .sort_preview import sort_preview
from .validation import PreviewError


BAPE_BRAND = "b3fcfcc319ba669fae2a92780cc62601"
ANF_BRAND = "e4df136a99874a164cf5910e8f8921c9"
HCO_BRAND = "ac21743329a6a4f80f7be4438c19c5ef"
PRICE_APP = "p3-bape-price-adjustment"
SORT_APP = "p3-anf-hco-new-product-sort"
MAX_REQUEST_BYTES = 2 * 1024 * 1024

PREVIEWS = {
    "bape-price-previews": ({BAPE_BRAND}, PRICE_APP, price_preview),
    "anf-hco-sort-previews": ({ANF_BRAND, HCO_BRAND}, SORT_APP, sort_preview),
}


def _json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False).encode("utf-8")


def _json_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON field")
    return result


def _invalid_constant(value):
    raise ValueError("non-finite JSON value")


def _content_length(environ):
    if (environ.get("CONTENT_TYPE", "").split(";", 1)[0].strip().lower() != "application/json"
            or environ.get("HTTP_CONTENT_ENCODING", "identity").lower() != "identity"):
        raise PreviewError("JSON_REQUIRED", status=415)
    length = environ.get("CONTENT_LENGTH", "")
    if not length or not length.isascii() or not length.isdecimal():
        raise PreviewError("CONTENT_LENGTH_REQUIRED", status=411)
    if len(length) > 7 or int(length) > MAX_REQUEST_BYTES:
        raise PreviewError("REQUEST_TOO_LARGE", status=413)
    return int(length)


@dataclass(frozen=True)
class PreparedPreview:
    brand_id: str
    application_id: str
    handler: Callable[[dict, str], dict]
    content_length: int

    def evaluate(self, raw: bytes | bytearray):
        if len(raw) != self.content_length:
            raise PreviewError("INVALID_JSON", status=400)
        try:
            request = json.loads(raw.decode("utf-8"), object_pairs_hook=_json_object, parse_constant=_invalid_constant)
        except (ValueError, RecursionError) as exc:
            raise PreviewError("INVALID_JSON", status=400) from exc
        if self.application_id in PROMOTION_APPS:
            return self.handler(request, self.brand_id)
        result = {
            "brand_id": self.brand_id, "application_id": self.application_id, "source": "SUPPLIED_SNAPSHOT",
            "writes_performed": 0, **self.handler(request, self.brand_id),
        }
        result["preview_sha256"] = sha256(_json_bytes(result)).hexdigest()
        return result


def prepare_preview(environ, authorize):
    path = environ.get("PATH_INFO", "")
    method = environ.get("REQUEST_METHOD", "")
    if path == "/api/p3/v1/health" and method == "GET":
        return {"status": "ok", "service": "p3-preview", "authorization_configured": authorize is not None}

    prefix = "/api/p3/v1/brands/"
    if not path.startswith(prefix):
        raise PreviewError("RESOURCE_NOT_FOUND", status=404)
    brand_id, _, route = path[len(prefix):].partition("/")
    if route in PROMOTION_APPS and EMPLOYEE_ID.fullmatch(brand_id):
        if (PROMOTION_APPS[route] == "BAPE") != (brand_id == BAPE_BRAND):
            raise PreviewError("RESOURCE_NOT_FOUND", status=404)
        application_id = route
    elif route in PREVIEWS and brand_id in PREVIEWS[route][0]:
        _, application_id, handler = PREVIEWS[route]
    else:
        raise PreviewError("RESOURCE_NOT_FOUND", status=404)
    if method != "POST":
        raise PreviewError("METHOD_NOT_ALLOWED", status=405)
    if authorize is None:
        raise PreviewError("P3_AUTHORIZATION_UNAVAILABLE", status=503)
    employee = authorize(environ, brand_id, application_id)
    if not employee or (route in PROMOTION_APPS and not isinstance(employee, str)):
        raise PreviewError("PERMISSION_DENIED", status=403)
    if application_id in PROMOTION_APPS:
        def handler(request, scoped_brand):
            if (application_id == "p3-bape-promotion-config" and isinstance(request, dict)
                    and request.get("operation") in ("prepare", "task", "claim", "report", "confirm",
                                                     "history", "task_export")):
                tasks = getattr(authorize, "coupon_tasks", None)
                if tasks is None:
                    raise PreviewError("COLLECTION_NOT_CONNECTED", status=503,
                                       message="尚未接通商品核对服务，请联系管理员。")
                result = tasks.handle(request, employee)
            else:
                result = promotion_workspace(request, scoped_brand, application_id, employee)
            # Upload and workbook generation can outlast a grant or session.
            if authorize(environ, scoped_brand, application_id) != employee:
                raise PreviewError("PERMISSION_DENIED", status=403)
            return result
    return PreparedPreview(brand_id, application_id, handler, _content_length(environ))


def preview_response(result):
    status, headers = 200, []
    if isinstance(result, PreviewError):
        status = result.status
        if status == 405:
            headers.append(("Allow", "POST"))
        error = {"code": result.code}
        if result.field:
            error["field"] = result.field
        if result.message:
            error["message"] = result.message
        result = {"error": error}
    payload = _json_bytes(result)
    headers.extend([("Content-Type", "application/json; charset=utf-8"), ("Content-Length", str(len(payload))),
                    ("Cache-Control", "no-store")])
    return status, headers, payload


def create_application(authorize=None):
    """Use a trusted, per-request employee authorizer. Without it previews fail closed."""

    def app(environ, start_response):
        try:
            result = prepare_preview(environ, authorize)
            if isinstance(result, PreparedPreview):
                result = result.evaluate(environ["wsgi.input"].read(result.content_length))
        except PreviewError as exc:
            result = exc
        status, headers, payload = preview_response(result)
        start_response(f"{status} {HTTPStatus(status).phrase}", headers)
        return [payload]

    return app

def configured_authorizer():
    core = os.getenv("OPS_P3_CORE_ORIGIN")
    public = os.getenv("OPS_P3_PUBLIC_ORIGIN")
    if bool(core) != bool(public):
        raise ValueError("Both P3 origin settings are required to enable Core authorization")
    if not core:
        return None
    authorizer = CoreEmployeeAuthorizer(core, public)
    store = os.getenv("OPS_P3_BAPE_STORE_ID")
    if store or os.getenv("OPS_P3_BAPE_WORKSPACE_BEARER"):
        from .coupon_tasks import configured_tasks
        authorizer.coupon_tasks = configured_tasks(authorizer.core_origin, store)
    return authorizer


def create_application_from_environment():
    return create_application(configured_authorizer())
