"""Employee session and action checks against Core."""

from collections.abc import Sequence
import hmac
import re
from typing import Protocol
from urllib.parse import urlsplit

from fastapi import HTTPException, Request
import httpx

from .core_files import https_origin


SESSION_COOKIE = "__Host-ops-core-session"
CSRF_COOKIE = "__Host-ops-core-csrf"
CSRF_HEADER = "X-CSRF-Token"


def checked_origin(value: str, allow_local_http: bool) -> str:
    if not isinstance(value, str):
        raise ValueError("HTTPS_ORIGIN_REQUIRED")
    if allow_local_http and re.fullmatch(r"http://127\.0\.0\.1(?::[0-9]+)?", value):
        # Accessing port also checks its range.
        if urlsplit(value).port != 0:
            return value
    return https_origin(value)


def valid_scope(brand_id: str, application_id: str) -> bool:
    return all(
        isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,160}", value)
        for value in (brand_id, application_id)
    )


class EmployeeAuthorizer(Protocol):
    def authenticate(
        self, request: Request, *, brand_id: str, application_id: str, actions: Sequence[str],
        module_id: str = "P4",
    ) -> str: ...


def _get(client: httpx.Client, path: str, *, params: dict | None = None) -> dict:
    try:
        response = client.get(path, params=params)
    except httpx.RequestError as exc:
        raise HTTPException(503, "CORE_AUTH_UNAVAILABLE") from exc
    if response.status_code == 401:
        raise HTTPException(401, "UNAUTHENTICATED")
    if response.status_code == 403:
        raise HTTPException(403, "PERMISSION_DENIED")
    if response.status_code != 200:
        raise HTTPException(503, "CORE_AUTH_UNAVAILABLE")
    try:
        data = response.json()
    except ValueError as exc:
        raise HTTPException(503, "CORE_AUTH_INVALID_RESPONSE") from exc
    if not isinstance(data, dict):
        raise HTTPException(503, "CORE_AUTH_INVALID_RESPONSE")
    return data


class CoreSessionAuthorizer:
    def __init__(
        self, *, public_origin: str, core_origin: str, timeout: float = 8.0,
        http_transport: httpx.BaseTransport | None = None, allow_local_http: bool = False,
    ) -> None:
        self.public_origin = checked_origin(public_origin, allow_local_http)
        self.core_origin = checked_origin(core_origin, allow_local_http)
        self.timeout = timeout
        self.http_transport = http_transport

    def authenticate(
        self, request: Request, *, brand_id: str, application_id: str, actions: Sequence[str],
        module_id: str = "P4",
    ) -> str:
        if (
            not valid_scope(brand_id, application_id)
            or module_id not in ("P1", "P2", "P3", "P4")
            or not isinstance(actions, Sequence) or isinstance(actions, (str, bytes))
            or not actions or not all(isinstance(a, str) and a.strip() for a in actions)
        ):
            raise HTTPException(422, "INVALID_AUTH_SCOPE")
        session = request.cookies.get(SESSION_COOKIE)
        if not session or not session.isascii():
            raise HTTPException(401, "UNAUTHENTICATED")
        if request.method not in ("GET", "HEAD"):
            csrf = request.cookies.get(CSRF_COOKIE)
            echo = request.headers.get(CSRF_HEADER)
            if (
                request.headers.get("origin") != self.public_origin
                or not csrf or not echo or not csrf.isascii() or not echo.isascii()
                or not hmac.compare_digest(csrf, echo)
            ):
                raise HTTPException(403, "CSRF_REJECTED")

        # A cookie jar belongs to one incoming request, including any Core Set-Cookie.
        with httpx.Client(
            base_url=self.core_origin + "/api/core/v1/", timeout=self.timeout,
            follow_redirects=False, trust_env=False, cookies={SESSION_COOKIE: session},
            transport=self.http_transport,
        ) as client:
            me = _get(client, "me")
            employee = me.get("employee_id")
            if not isinstance(employee, str) or not employee.strip() or me.get("status", "ACTIVE") != "ACTIVE":
                raise HTTPException(401, "UNAUTHENTICATED")
            grants = _get(client, "me/permissions", params={
                "brand_id": brand_id, "module_id": module_id, "application_id": application_id,
            })

        permissions = grants.get("permissions", [])
        if (
            grants.get("employee_id", employee) != employee
            or grants.get("brand_id", brand_id) != brand_id
            or not isinstance(permissions, list)
        ):
            raise HTTPException(503, "CORE_AUTH_INVALID_RESPONSE")
        allowed = {
            item["action"] for item in permissions
            if isinstance(item, dict) and isinstance(item.get("action"), str)
            and item.get("module_id", module_id) == module_id
            and item.get("application_id", application_id) == application_id
        }
        if not allowed.issuperset(actions):
            raise HTTPException(403, "PERMISSION_DENIED")
        return employee
