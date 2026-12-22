"""Core employee-session permission check for a same-origin preview request."""

import json
import re
from hmac import compare_digest
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .validation import PreviewError


PROMOTION_APPS = {"p3-bape-promotion-config": "BAPE", "p3-aape-promotion-config": "AAPE"}
SESSION_COOKIE = "__Host-ops-core-session"
CSRF_COOKIE = "__Host-ops-core-csrf"
TOKEN = re.compile(r"[A-Za-z0-9_-]{1,256}")
EMPLOYEE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
MAX_CORE_RESPONSE = 64 * 1024


def _origin(value, *, allow_loopback=False):
    url = urlsplit(value)
    loopback = url.hostname in {"127.0.0.1", "::1", "localhost"}
    if (not url.hostname or url.username is not None or url.password is not None
            or url.path not in {"", "/"} or url.query or url.fragment
            or (url.scheme != "https" and not (allow_loopback and loopback and url.scheme == "http"))):
        raise ValueError("Expected a fixed HTTPS origin or an explicitly allowed loopback HTTP upstream")
    if url.port == 0 or any(not char.isprintable() or char.isspace() for char in value):
        raise ValueError("Invalid Core or Portal origin")
    return value.rstrip("/")


def _cookie(header, name):
    values = []
    for pair in header.split(";"):
        key, separator, value = pair.strip().partition("=")
        if separator and key == name:
            values.append(value)
    return values[0] if len(values) == 1 and TOKEN.fullmatch(values[0]) else ""


class _NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class CoreEmployeeAuthorizer:
    """Send the session only to fixed Core permission and task entry routes."""

    def __init__(self, core_origin, public_origin, *, open_request=None, coupon_tasks=None):
        self.coupon_tasks = coupon_tasks
        self.core_origin = _origin(core_origin, allow_loopback=True)
        self.public_origin = _origin(public_origin)
        self.open_request = open_request or build_opener(ProxyHandler({}), _NoRedirects()).open

    def __call__(self, environ, brand_id, application_id):
        cookies = environ.get("HTTP_COOKIE", "")
        session = _cookie(cookies, SESSION_COOKIE)
        if not session:
            raise PreviewError("UNAUTHENTICATED", status=401)
        csrf = environ.get("HTTP_X_CSRF_TOKEN", "")
        if (environ.get("HTTP_ORIGIN") != self.public_origin or not TOKEN.fullmatch(csrf)
                or not compare_digest(csrf, _cookie(cookies, CSRF_COOKIE))):
            raise PreviewError("CSRF_FAILED", status=403)
        query = urlencode({"brand_id": brand_id, "module_id": "P3", "application_id": application_id})
        grants = self._read(session, "permissions?" + query)
        employee = grants.get("employee_id") if isinstance(grants, dict) else None
        if (not isinstance(employee, str) or not EMPLOYEE_ID.fullmatch(employee)
                or grants.get("brand_id") != brand_id or not isinstance(grants.get("permissions"), list)):
            raise PreviewError("INVALID_CORE_IDENTITY_RESPONSE", status=503)
        allowed = {grant["action"] for grant in grants["permissions"]
                   if isinstance(grant, dict) and grant.get("module_id") == "P3"
                   and grant.get("application_id") == application_id and isinstance(grant.get("action"), str)}
        if "view" not in allowed:
            raise PreviewError("PERMISSION_DENIED", status=403)
        if application_id in PROMOTION_APPS:
            if not {"execute", "file.upload", "file.download"} <= allowed:
                raise PreviewError("PERMISSION_DENIED", status=403)
            scope = {"brand_id": brand_id, "application_id": application_id}
            entry = self._read(session, "workbench-task-entry?" + urlencode(scope))
            if entry != {**scope, "module_id": "P3", "entry": "P3_PROMOTION_PREVIEW", "reason": "AVAILABLE"}:
                raise PreviewError("PERMISSION_DENIED", status=403)
        return employee

    def _read(self, session, relative):
        request = Request(
            self.core_origin + "/api/core/v1/me/" + relative,
            headers={"Cookie": f"{SESSION_COOKIE}={session}", "Accept": "application/json"}, method="GET",
        )
        try:
            with self.open_request(request, timeout=5) as response:
                raw = response.read(MAX_CORE_RESPONSE + 1)
                if response.status != 200 or len(raw) > MAX_CORE_RESPONSE:
                    raise PreviewError("CORE_UNAVAILABLE", status=503)
                return json.loads(raw)
        except HTTPError as exc:
            with exc:
                if exc.code in {401, 403, 404}:
                    code = {401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "RESOURCE_NOT_FOUND"}[exc.code]
                    raise PreviewError(code, status=exc.code) from exc
                raise PreviewError("CORE_UNAVAILABLE", status=503) from exc
        except (URLError, OSError, ValueError) as exc:
            raise PreviewError("CORE_UNAVAILABLE", status=503) from exc
