"""Bridge the P4 web API to employee- and resource-scoped Core operations."""
from datetime import datetime, timedelta
import re

import httpx
from fastapi import HTTPException

from .platform import digest
from .web_authority import APP, BRAND, CSRF, SESSION, https_origin


class CoreReviewDevices:
    def __init__(self, origin, *, brand=BRAND, application=APP, transport=None):
        self.brand, self.application, self.transport = brand, application, transport
        self.url = https_origin(origin) + "/api/core/v1/automation/"

    def session(self, request):
        cookies = {key: request.cookies[key] for key in (SESSION, CSRF) if key in request.cookies}
        return httpx.Client(base_url=self.url, transport=self.transport, cookies=cookies, trust_env=False, timeout=10,
                            headers={k: request.headers[k] for k in ("Origin", "X-CSRF-Token") if k in request.headers})

    def device(self, request, employee):
        with self.session(request) as client:
            result = client.get("my-review-resources", params={"brand_id": self.brand, "application_id": self.application})
            result.raise_for_status()
            rows = result.json()["resources"]
        if self.application != APP:
            return {"state": "READY" if rows else "OFFLINE", "message": "复核设备已连接" if rows else "等待已授权员工设备连接"}
        if rows:
            return {"state": "READY", "message": "碧柔复查助手和 Chrome 插件已连接"}
        return {"state": "OFFLINE", "message": "请从碧柔品牌工具集安装助手和 Chrome 插件，完成配对后打开 Chrome。"}

    def envelope(self, task, due=None):
        tid = task["task_id"]
        issued = datetime.fromisoformat(task["dispatch_issued_at"].replace("Z", "+00:00"))
        body = {"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_REQUEST",
                "task_id": tid, "idempotency_key": tid, "task_type": "review",
                "source_application": "ops-p4-review", "application_id": self.application, "brand_id": self.brand,
                "execution_target": "EMPLOYEE_AGENT", "target_account_ref": digest([self.brand, task["shop_id"]]),
                "payload_schema_version": "1.0.0", "payload_ref": tid, "issued_at": task["dispatch_issued_at"],
                "expires_at": ((due or issued) + timedelta(hours=2)).isoformat().replace("+00:00", "Z"),
                "required_runtime_capabilities": ["review"], "required_agent_version": "1.0.0"}
        if task.get("execution_device") == "browser":
            # Older Core installations must reject rather than queue an employee-agent lease.
            body["task_type"] = "review_browser"
        elif task.get("operation") == "anf_activity_list":
            body.update(task_type="anf_activity_list", required_runtime_capabilities=["anf_activity_list"],
                        required_agent_version="1.1.0")
        return body

    def schedules(self, request):
        with self.session(request) as client:
            result = client.get("my-review-schedules")
            result.raise_for_status()
            rows = result.json().get("items")
        if not isinstance(rows, list):
            raise HTTPException(503, "SCHEDULE_RECEIPT_MISMATCH")
        return {row["execution_id"]: row for row in rows if isinstance(row,dict) and
                isinstance(row.get("execution_id"),str) and row.get("brand_id")==self.brand
                and row.get("application_id")==self.application}

    def schedule(self, request, task, due, setup=None):
        timestamp = due.isoformat()
        with self.session(request) as client:
            body = self.envelope(task, due)
            if setup:
                body["browser_setup"] = setup.model_dump(exclude_unset=True)
            result = client.post("my-review-schedules", json={"envelope": body, "due_at": timestamp})
            self.check_setup(result, setup)
            receipt = result.json()
        if (not isinstance(receipt, dict) or receipt.get("task_id") != task["task_id"]
                or receipt.get("brand_id") != self.brand or receipt.get("application_id") != self.application
                or receipt.get("status") not in {"SCHEDULED","DISPATCHED","CANCELLED","BLOCKED"}
                or not all(isinstance(receipt.get(k),str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}",receipt[k])
                           for k in ("schedule_id","execution_id"))):
            raise HTTPException(503, "SCHEDULE_RECEIPT_MISMATCH")
        try:
            if datetime.fromisoformat(receipt["due_at"].replace("Z","+00:00")) != due:
                raise ValueError
        except (AttributeError,KeyError,TypeError,ValueError):
            raise HTTPException(503, "SCHEDULE_RECEIPT_MISMATCH")
        return receipt

    @staticmethod
    def check_setup(response, setup):
        if setup and response.status_code == 409:
            try:
                if response.json()['error']['code'] == 'OPERATION_GATE_OCCUPIED':
                    raise HTTPException(409, 'OPERATION_GATE_OCCUPIED')
            except (KeyError, ValueError, TypeError):
                pass
        response.raise_for_status()

    def dispatch(self, request, task, setup=None):
        tid = task["task_id"]
        body = self.envelope(task)
        with self.session(request) as client:
            result = client.get("my-review-executions/" + tid, params={"brand_id": self.brand, "application_id": self.application})
            if setup and result.status_code != 404:
                result.raise_for_status()
            if result.status_code == 404 or setup:
                if setup:
                    body["browser_setup"] = setup.model_dump(exclude_unset=True)
                result = client.post("my-review-executions", json=body)
            self.check_setup(result, setup)
            receipt = result.json()
        if receipt.get("task_id") != tid or receipt.get("source_application") != "ops-p4-review":
            raise HTTPException(503, "DISPATCH_RECEIPT_MISMATCH")
        if receipt.get("dispatch_state") == "SCHEDULED":
            raise HTTPException(409,"TASK_ALREADY_SCHEDULED")
        return receipt["execution_id"]

    def lease(self, request, task):
        h = request.headers
        auth = h.get("Authorization", "")
        rid = h.get("X-P4-Resource-Id", "")
        eid = task["execution_id"]
        if (not auth.startswith("Bearer ") or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", rid)
                or h.get("X-P4-Execution-Id") != eid):
            raise HTTPException(403, "DEVICE_LEASE_REQUIRED")
        try:
            scope = {"task_id": task["task_id"], "application_id": self.application, "brand_id": self.brand,
                     "lease_id": h["X-P4-Lease-Id"], "fencing_token": int(h["X-P4-Fencing-Token"]),
                     "resource_id": rid, "resource_generation": int(h["X-P4-Resource-Generation"])}
        except (ValueError, KeyError):
            raise HTTPException(403, "DEVICE_LEASE_REQUIRED")
        with httpx.Client(base_url=self.url, transport=self.transport, headers={"Authorization": auth}, trust_env=False, timeout=8) as client:
            response = client.post(f"executions/{eid}/lease-checks", json=scope)
            response.raise_for_status()
            verified = response.json()
        expected = {**scope, "employee_id": task["employee_id"], "execution_id": eid, "execution_target": "EMPLOYEE_AGENT"}
        if any(verified.get(k) != v for k, v in expected.items()):
            raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH")
        return verified

    def read_execution(self, request, task):
        with self.session(request) as client:
            response = client.get('my-review-executions/' + task['task_id'], params={
                'brand_id': self.brand, 'application_id': self.application})
            if response.status_code == 404:
                try:
                    if response.json()['error']['code'] == 'RESOURCE_NOT_FOUND':
                        return None
                except (KeyError, TypeError, ValueError):
                    pass
                raise HTTPException(503, 'EXECUTION_RECEIPT_UNCONFIRMED')
            response.raise_for_status()
            return response.json()

    def service_execution(self, client, task_id, *, body=None, key=None):
        if (getattr(client, 'brand_id', None), getattr(client, 'application_id', None)) != (self.brand, self.application):
            raise HTTPException(503, 'TASK_WORKSPACE_SCOPE_MISMATCH')
        path = client.path + '/' + task_id + '/execution'
        if body is not None:
            return client._request_at('POST', path, (202,), idempotency_key=key, json=body)
        value = client._request_at('GET', path, (200, 404))
        error = value.get('error') if isinstance(value, dict) else None
        if isinstance(error, dict) and error.get('code') == 'RESOURCE_NOT_FOUND':
            return None
        return value

    def claim_service_execution(self, client, key):
        if (getattr(client, 'brand_id', None), getattr(client, 'application_id', None)) != (self.brand, self.application):
            raise HTTPException(503, 'TASK_WORKSPACE_SCOPE_MISMATCH')
        path = client.path.rsplit('/tasks', 1)[0] + '/execution-claims'
        return client._request_at('POST', path, (200,), idempotency_key=key, json={})

    def report_service_execution(self, client, task_id, body, key):
        if (getattr(client, 'brand_id', None), getattr(client, 'application_id', None)) != (self.brand, self.application):
            raise HTTPException(503, 'TASK_WORKSPACE_SCOPE_MISMATCH')
        return client._request_at('POST', client.path + '/' + task_id + '/execution/reports', (200,),
                                  idempotency_key=key, json=body)
