"""Employee authentication uses the same public origin and verified Core session."""

import hmac
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException

from .core_files import file_scope

BRAND = "f394db42f21dc0b14546113c6bad3224"
APP = "p4-biore-review"
SESSION = "__Host-ops-core-session"
CSRF = "__Host-ops-core-csrf"


def https_origin(value):
    p = urlsplit(value)
    if (
        p.scheme != "https"
        or not p.hostname
        or p.username
        or p.password
        or p.path not in ("", "/")
        or p.query
        or p.fragment
    ):
        raise ValueError("HTTPS_ORIGIN_REQUIRED")
    return value.rstrip("/")


class WebAuthority:
    def __init__(self, origin, core, service, devices=None):
        self.origin = https_origin(origin)
        self.core = https_origin(core)
        self.service = service
        self.devices = devices

    def employee(self, request, action):
        session = request.cookies.get(SESSION)
        if not session:
            raise HTTPException(401, "UNAUTHENTICATED")
        if request.method not in ("GET", "HEAD"):
            csrf = request.cookies.get(CSRF, "")
            echo = request.headers.get("X-CSRF-Token", "")
            if (
                request.headers.get("origin") != self.origin
                or not csrf
                or not csrf.isascii()
                or not echo.isascii()
                or not hmac.compare_digest(csrf, echo)
            ):
                raise HTTPException(403, "CSRF_REJECTED")
        # Never reuse an employee's cookies for another request.
        with httpx.Client(
            base_url=self.core + "/api/core/v1/",
            timeout=8,
            follow_redirects=False,
            trust_env=False,
            cookies={SESSION: session},
        ) as client:
            me = client.get("me")
            me.raise_for_status()
            permissions = client.get(
                "me/permissions", params={"brand_id": BRAND, "module_id": "P4", "application_id": APP}
            )
            permissions.raise_for_status()
            if not any(row.get("action") == action for row in permissions.json().get("permissions", [])):
                raise HTTPException(403, "PERMISSION_DENIED")
            employee = me.json().get("employee_id")
            if not isinstance(employee, str) or not employee:
                raise HTTPException(401, "UNAUTHENTICATED")
            return employee

    def intent(self, task):
        res = self.service.http.post(
            "service-task-intents",
            json={**file_scope(task), "employee_id": task["employee_id"]},
            headers={"Authorization": "Bearer " + self.service.workload_bearer()},
        )
        res.raise_for_status()

    def device(self, request, employee):
        if self.devices is None:
            return {"state": "UNAVAILABLE", "message": "员工设备身份服务尚未接入"}
        return self.devices.device(request, employee)

    def dispatch(self, request, task):
        if self.devices is None:
            raise HTTPException(503, "DEVICE_AUTHORITY_UNAVAILABLE")
        self.service._credential(file_scope(task))
        return self.devices.dispatch(request, task)

    def schedules(self, request):
        if self.devices is None:
            raise HTTPException(503,"DEVICE_AUTHORITY_UNAVAILABLE")
        return self.devices.schedules(request)

    def schedule(self, request, task, due):
        if self.devices is None:
            raise HTTPException(503, "DEVICE_AUTHORITY_UNAVAILABLE")
        self.service._credential(file_scope(task))
        return self.devices.schedule(request, task, due)

    def lease(self, request, task):
        if self.devices is None:
            raise HTTPException(503, "DEVICE_AUTHORITY_UNAVAILABLE")
        return self.devices.lease(request, task)
