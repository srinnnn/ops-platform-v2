"""P3 task acceptance against a synthetic Core workspace. No browser calls."""

import os
import re
from hashlib import sha256

from .clearance_preview import APPLICATION, BRANDS, member_digest
from .clearance_rules import KIC_FORMAT, MAX_BATCH_SIZE
from .clearance_workbook import HEX
from .validation import PreviewError, fields


TASK_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


def isolated_bearer(brand_id):
    if os.getenv("OPS_P3_CLEARANCE_ISOLATED_TASKS") != "1":
        return ""
    return os.getenv(f"OPS_P3_CLEARANCE_{BRANDS[brand_id][0]}_WORKSPACE_BEARER", "")


def preview_digest(value, field="preview_sha256"):
    if not isinstance(value, str) or not HEX.fullmatch(value):
        raise PreviewError("INVALID_PREVIEW_DIGEST", field)
    return value


def isolated_task(request, preview, brand_id, employee_id, authorizer):
    bearer = isolated_bearer(brand_id)
    if not bearer or not isinstance(employee_id, str) or not hasattr(authorizer, "core_origin"):
        raise PreviewError("RESOURCE_NOT_FOUND", status=404)
    fields(request, "request", ("operation", "task_id"),
           ("preview", "preview_sha256", "expected_revision"))
    task_id = request["task_id"]
    if not isinstance(task_id, str) or not TASK_ID.fullmatch(task_id):
        raise PreviewError("INVALID_TASK_ID", "task_id")
    try:
        import httpx
        from platform_task_workspace import TaskWorkspaceClient, WorkspaceError
    except ImportError as exc:
        raise PreviewError("TASK_WORKSPACE_UNAVAILABLE", status=503) from exc
    with httpx.Client(base_url=authorizer.core_origin + "/api/core/v1/", timeout=12, trust_env=False) as http:
        workspace = TaskWorkspaceClient(http, "P3", APPLICATION, brand_id, lambda: bearer)
        try:
            return task_action(request, workspace, task_id, brand_id, employee_id, preview)
        except WorkspaceError as exc:
            raise PreviewError(exc.code, status=exc.status_code) from exc


def task_action(request, workspace, task_id, brand_id, employee_id, preview):
    operation = request["operation"]
    if operation == "freeze":
        fields(request, "request", ("operation", "task_id", "preview", "preview_sha256"))
        digest = preview_digest(request["preview_sha256"])
        current = preview(request["preview"])
        if current.get("preview_sha256") != digest:
            raise PreviewError("CLEARANCE_PREVIEW_CHANGED", status=409)
        plan = {"state": "FROZEN", "brand_id": brand_id, "preview_sha256": digest,
                "target_category": current["target_category"], "channel": current["channel"],
                "members_sha256": current["members_sha256"], "member_count": current["member_count"],
                "batches": current["batches"], "writes_performed": 0, "synthetic": True}
        view = task_summary(plan)
        row = workspace.create(task_id, employee_id, task_id, digest, plan, view)
        return owned_task(row, task_id, brand_id, employee_id)
    if operation == "read":
        fields(request, "request", ("operation", "task_id"))
        return owned_task(workspace.get(task_id), task_id, brand_id, employee_id)
    if operation not in ("simulate", "rollback"):
        raise PreviewError("INVALID_TASK_OPERATION", "operation")
    fields(request, "request", ("operation", "task_id", "preview_sha256", "expected_revision"))
    digest = preview_digest(request["preview_sha256"])
    row = workspace.get(task_id)
    view = owned_task(row, task_id, brand_id, employee_id)
    expected = request["expected_revision"]
    if type(expected) is not int or expected != view["revision"] or view["preview_sha256"] != digest:
        raise PreviewError("CLEARANCE_TASK_REVISION_CONFLICT", status=409)
    old_state, new_state = ("FROZEN", "SIMULATED") if operation == "simulate" else ("SIMULATED", "SIMULATED_ROLLBACK")
    if view["state"] != old_state:
        raise PreviewError("CLEARANCE_TASK_STATE_CONFLICT", status=409)
    payload = row["payload"]
    plan = {**payload, "state": new_state}
    plan["receipt_sha256"] = sha256(f"{task_id}\n{digest}\n{new_state}\n{expected}".encode()).hexdigest()
    return owned_task(workspace.replace(task_id, expected, plan, task_summary(plan)), task_id, brand_id, employee_id)


def task_summary(plan):
    names = ("state", "brand_id", "target_category", "channel", "preview_sha256", "members_sha256",
             "member_count", "writes_performed", "synthetic")
    result = {key: plan[key] for key in names}
    if "receipt_sha256" in plan:
        result["receipt_sha256"] = plan["receipt_sha256"]
    return result


def owned_task(row, task_id, brand_id, employee_id):
    if row["employee_id"] != employee_id:
        raise PreviewError("RESOURCE_NOT_FOUND", status=404)
    summary, payload = row["summary"], row["payload"]
    try:
        matching_payload = task_summary(payload) == summary
    except KeyError:
        matching_payload = False
    state = summary.get("state")
    revision = row["revision"]
    transitions = {"FROZEN": 1, "SIMULATED": 2, "SIMULATED_ROLLBACK": 3}
    digest = row["request_sha256"]
    receipt = None if revision == 1 else sha256(f"{task_id}\n{digest}\n{state}\n{revision - 1}".encode()).hexdigest()
    batches = payload.get("batches")
    if (row["task_id"] != task_id or row["idempotency_key"] != task_id or not matching_payload
            or summary.get("brand_id") != brand_id or summary.get("channel") != BRANDS[brand_id][1]
            or not isinstance(summary.get("target_category"), str)
            or not re.fullmatch(r"[0-9]{4} (?:新增 (?:ANF|HCO) [男女]装|全部整合 [男女])", summary["target_category"])
            or summary.get("synthetic") is not True or type(summary.get("writes_performed")) is not int
            or summary["writes_performed"] != 0 or summary.get("preview_sha256") != digest
            or not isinstance(state, str) or transitions.get(state) != revision
            or summary.get("receipt_sha256") != receipt
            or not isinstance(batches, list) or not batches
            or not all(isinstance(batch, list) and 0 < len(batch) <= MAX_BATCH_SIZE for batch in batches)):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    members = [code for batch in batches for code in batch]
    if (not all(isinstance(code, str) and len(code) <= 64 and KIC_FORMAT.fullmatch(code) for code in members)
            or type(summary.get("member_count")) is not int or summary["member_count"] != len(members)
            or len(set(members)) != len(members) or summary.get("members_sha256") != member_digest(members)):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    return {**task_summary(payload), "task_id": task_id, "revision": revision, "application_id": APPLICATION}
