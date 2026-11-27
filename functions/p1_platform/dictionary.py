"""Read a versioned Core dictionary for one bound employee task."""
import os
import re

import httpx

from .boundary import CORE_PREFIX, CSRF_COOKIE, SESSION_COOKIE


class DictionaryPending(Exception):
    """Safe for task status; never includes upstream response bodies or credentials."""


async def read_dictionary(boundary, request, job_id, report, version=None):
    secret = os.getenv("OPS_BUSINESS_CORE_WORKLOAD_SECRET", "")
    if not secret or not boundary.core_origin.startswith("https://"):
        raise DictionaryPending("等待 HTTPS Core 地址和服务端工作负载配置")
    scope = {"module_id": "P1", "brand_id": boundary.brand_id,
             "application_id": boundary.application_id, "report": report}
    # Binding uses the current employee session only. The credential client never receives it.
    async def call(client, method, route, **kwargs):
        try:
            result = await client.request(method, CORE_PREFIX + route, **kwargs)
            if not result.is_success:
                raise DictionaryPending(f"Core {route.split('/')[1]} 返回 {result.status_code}，请核对开通、授权或服务状态")
            body = result.json()
            if isinstance(body, dict):
                return body
        except (httpx.HTTPError, ValueError):
            pass
        raise DictionaryPending("Core 请求无有效回执，请恢复后继续原任务")
    options = dict(base_url=boundary.core_origin, transport=boundary._transport, trust_env=False,
                   follow_redirects=False, timeout=10)
    boundary.verify_write(request)
    csrf = request.cookies[CSRF_COOKIE]
    async with httpx.AsyncClient(**options, cookies={SESSION_COOKIE: boundary._session(request),
                                                     CSRF_COOKIE: csrf}) as employee:
        bound = await call(employee, "PUT", "/service-task-bindings/" + job_id, json=scope,
                           headers={"Origin": boundary.public_origin, "X-CSRF-Token": csrf})
        if not isinstance(bound.get("binding_id"), str) or not bound["binding_id"]:
            raise DictionaryPending("Core 尚未确认任务归属")
    async with httpx.AsyncClient(**options) as service:
        credential = await call(service, "POST", "/service-credentials", json={**scope, "task_id": job_id},
                                headers={"Authorization": "Bearer " + secret})
        token = credential.get("access_token")
        if str(credential.get("token_type", "")).lower() != "bearer" or not isinstance(token, str) or not token:
            raise DictionaryPending("Core 尚未签发有效的任务凭据")
        params = {"application_id": boundary.application_id, "report": report}
        if version:
            params["catalog_version"] = version
        data = await call(service, "GET", f"/brands/{boundary.brand_id}/field-dictionary",
                          params=params, headers={"Authorization": "Bearer " + token})
    if (data.get("brand_id") != boundary.brand_id or not isinstance(data.get("catalog_version"), str)
            or not data["catalog_version"] or (version and data["catalog_version"] != version)
            or not re.fullmatch("[0-9a-f]{64}", str(data.get("catalog_sha256", "")))
            or not isinstance(data.get("mappings"), list)):
        raise DictionaryPending("Core 字典版本、品牌或摘要未能核实")
    return data
