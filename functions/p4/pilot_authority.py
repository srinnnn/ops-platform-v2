"""Employee requests and task-scoped file grants for configured P4 pilots."""

from __future__ import annotations

import hmac
import re
from uuid import uuid4

import httpx
from fastapi import HTTPException

from .core_files import file_scope
from .web_authority import CSRF, SESSION, https_origin
from .web_device_authority import CoreReviewDevices


class PilotAuthority:
    def __init__(self, public_origin, core_origin, service, transport=None):
        self.public = https_origin(public_origin)
        self.core = https_origin(core_origin)
        self.service = service
        self.transport = transport

    def session(self, request):
        cookies = {k: request.cookies[k] for k in (SESSION, CSRF) if k in request.cookies}
        if not cookies.get(SESSION):
            raise HTTPException(401, "UNAUTHENTICATED")
        headers = {}
        if request.method not in ("GET", "HEAD"):
            token = cookies.get(CSRF, "")
            echo = request.headers.get("x-csrf-token", "")
            if (
                request.headers.get("origin") != self.public
                or not token
                or not token.isascii()
                or not echo.isascii()
                or not hmac.compare_digest(token, echo)
            ):
                raise HTTPException(403, "CSRF_REJECTED")
            headers = {"Origin": self.public, "X-CSRF-Token": echo}
        return httpx.Client(
            base_url=self.core + "/api/core/v1/",
            transport=self.transport,
            cookies=cookies,
            headers=headers,
            trust_env=False,
            timeout=10,
        )

    def employee(self, request, brand, app, action):
        with self.session(request) as client:
            employee = client.get("me").raise_for_status().json()["employee_id"]
            scope = {"brand_id": brand, "module_id": "P4", "application_id": app}
            grant = client.get("me/permissions", params=scope).raise_for_status().json()
        if not isinstance(employee, str) or not employee:
            raise HTTPException(401, "UNAUTHENTICATED")
        if (
            grant.get("employee_id") != employee
            or grant.get("brand_id") != brand
            or not any(
                (row.get("module_id"), row.get("application_id"), row.get("action")) == ("P4", app, action)
                for row in grant.get("permissions", [])
            )
        ):
            raise HTTPException(403, "PERMISSION_DENIED")
        return employee

    def bind(self, request, task):
        scope = file_scope(task)
        if self.service is None:
            raise HTTPException(503, "WORKLOAD_UNAVAILABLE")
        self.service.http.post(
            "service-task-intents",
            json={**scope, "employee_id": task["employee_id"]},
            headers={"Authorization": "Bearer " + self.service.workload_bearer()},
        ).raise_for_status()
        body = {k: v for k, v in scope.items() if k != "task_id"}
        with self.session(request) as client:
            res = (
                client.put("service-task-bindings/" + task["task_id"], json=body).raise_for_status().json()
            )
        if res.get("state") != "ACTIVE" or not res.get("binding_id"):
            raise HTTPException(503, "BINDING_UNCONFIRMED")
        return res

    def devices(self, brand, app):
        return CoreReviewDevices(self.core, brand=brand, application=app, transport=self.transport)

    def download(self, request, task, file, authorization=None):
        path = "files/" + file["file_id"]
        with self.session(request) as client:
            if authorization is None:
                receipt = (
                    client.post(
                        path + "/access-authorizations",
                        json={
                            "brand_id": task["brand_id"],
                            "operation": "DOWNLOAD",
                            "reason": "P4 review artifact",
                        },
                        headers={"Idempotency-Key": uuid4().hex},
                    )
                    .raise_for_status()
                    .json()
                )
                if receipt.get("file_id") != file["file_id"] or not re.fullmatch(
                    r"[a-zA-Z0-9_-]{1,160}", receipt.get("authorization_id") or ""
                ):
                    raise HTTPException(503, "DOWNLOAD_GRANT_UNCONFIRMED")
                return receipt
            response = client.get(
                path + "/content", params={"brand_id": task["brand_id"], "authorization_id": authorization}
            ).raise_for_status()
            return response.content
