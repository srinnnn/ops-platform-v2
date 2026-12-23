"""Stateless, read-only P3 preview HTTP entry."""

import json
import os
from dataclasses import dataclass
from hashlib import sha256
from http import HTTPStatus
from typing import Callable

from .auth import CoreEmployeeAuthorizer
from .clearance_preview import APPLICATION, BRANDS, clearance_preview
from .clearance_workbook import workbook_preview_input
from .clearance_source import collection_preview_input
from .clearance_task import isolated_task, isolated_bearer, task_mode
from .price_preview import price_preview
from .rapido_preview import rapido_preview
from .sort_preview import sort_preview
from .validation import PreviewError


BAPE_BRAND = "b3fcfcc319ba669fae2a92780cc62601"
ANF_BRAND = "e4df136a99874a164cf5910e8f8921c9"
HCO_BRAND = "ac21743329a6a4f80f7be4438c19c5ef"
RAPIDO_BRAND = "842552234f8c9496f6c55ba2359ae221"
PRICE_APP = "p3-bape-price-adjustment"
SORT_APP = "p3-anf-hco-new-product-sort"
RAPIDO_APP = "p3-rapido-promotion"
MAX_REQUEST_BYTES = 2 * 1024 * 1024

PREVIEWS = {
    "anf-hco-clearance-previews": (BRANDS, APPLICATION, clearance_preview),
    "bape-price-previews": ({BAPE_BRAND}, PRICE_APP, price_preview),
    "anf-hco-sort-previews": ({ANF_BRAND, HCO_BRAND}, SORT_APP, sort_preview),
    "rapido-promotion-previews": ({RAPIDO_BRAND}, RAPIDO_APP, rapido_preview),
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
    prepare_input: Callable | None = None
    task_handler: Callable | None = None
    prepare_collection: Callable | None = None

    def evaluate(self, raw: bytes | bytearray):
        if len(raw) != self.content_length:
            raise PreviewError("INVALID_JSON", status=400)
        try:
            request = json.loads(raw.decode("utf-8"), object_pairs_hook=_json_object, parse_constant=_invalid_constant)
        except (ValueError, RecursionError) as exc:
            raise PreviewError("INVALID_JSON", status=400) from exc
        if self.task_handler is not None:
            return self.task_handler(request, self.build_preview)
        return self.build_preview(request)

    def build_preview(self, request):
        collection = None
        if self.prepare_collection is not None and isinstance(request, dict) and "source_collection_id" in request:
            request, collection = self.prepare_collection(request)
        from_file = self.prepare_input is not None and isinstance(request, dict) and "file" in request
        if from_file:
            file_reference = request["file"]
            request = self.prepare_input(request)
        result = {
            "brand_id": self.brand_id, "application_id": self.application_id,
            "source": "CORE_FILE" if from_file else "CORE_COLLECTION" if collection else "SUPPLIED_SNAPSHOT",
            "writes_performed": 0, **self.handler(request, self.brand_id),
        }
        if "standard" in result:
            result["standard_sha256"] = sha256(_json_bytes(result["standard"])).hexdigest()
        if from_file:
            result["file"] = {key: file_reference[key] for key in ("file_id", "sha256")}
        if collection:
            result["collection"] = collection
        if self.application_id == APPLICATION:
            result["isolated_task_available"] = task_mode() == "isolated" and bool(isolated_bearer(self.brand_id))
            if task_mode() == "execution" and isolated_bearer(self.brand_id):
                result["execution_task_available"] = True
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
    isolated = route == "anf-hco-clearance-isolated-tasks"
    if isolated:
        if brand_id not in BRANDS or not isolated_bearer(brand_id):
            raise PreviewError("RESOURCE_NOT_FOUND", status=404)
        application_id, handler = APPLICATION, clearance_preview
    else:
        if route not in PREVIEWS or brand_id not in PREVIEWS[route][0]:
            raise PreviewError("RESOURCE_NOT_FOUND", status=404)
        _, application_id, handler = PREVIEWS[route]
    if method != "POST":
        raise PreviewError("METHOD_NOT_ALLOWED", status=405)
    if authorize is None:
        raise PreviewError("P3_AUTHORIZATION_UNAVAILABLE", status=503)
    employee = authorize(environ, brand_id, application_id)
    if not employee:
        raise PreviewError("PERMISSION_DENIED", status=403)
    prepare_input = None
    prepare_collection = None
    if handler is clearance_preview:
        def prepare_input(payload):
            return workbook_preview_input(payload, brand_id, environ, authorize)
        def prepare_collection(payload):
            return collection_preview_input(payload, brand_id, employee, environ, authorize)
    task_handler = None
    if isolated:
        def task_handler(body, preview):
            return isolated_task(body, preview, brand_id, employee, authorize)
    return PreparedPreview(brand_id, application_id, handler, _content_length(environ), prepare_input, task_handler, prepare_collection)


def preview_response(result):
    status, headers = 200, []
    if isinstance(result, PreviewError):
        status = result.status
        if status == 405:
            headers.append(("Allow", "POST"))
        error = {"code": result.code}
        if result.field:
            error["field"] = result.field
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
    return CoreEmployeeAuthorizer(core, public) if core else None


def create_application_from_environment():
    return create_application(configured_authorizer())
