"""Freeze P3 plans and register their owner in the Core task workspace."""

import os
import re
from hashlib import sha256

from .clearance_preview import APPLICATION, BRANDS, member_digest, plan_date
from .clearance_rules import KIC_FORMAT, MAX_BATCH_SIZE, RULE_VERSION
from .clearance_workbook import HEX
from .validation import PreviewError, fields


TASK_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
SCOPE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")


def valid_execution_scope(value):
    return (isinstance(value, dict) and set(value) == {"shop_id", "resource_id", "resource_generation"}
            and all(isinstance(value[key], str) and SCOPE_ID.fullmatch(value[key])
                    for key in ("shop_id", "resource_id"))
            and type(value["resource_generation"]) is int and 1 <= value["resource_generation"] <= 9007199254740991)


def task_mode():
    isolated = os.getenv("OPS_P3_CLEARANCE_ISOLATED_TASKS") == "1"
    execution = os.getenv("OPS_P3_CLEARANCE_EXECUTION") == "1"
    if isolated == execution:
        return None
    return "isolated" if isolated else "execution"


def isolated_bearer(brand_id):
    if task_mode() is None:
        return ""
    return os.getenv(f"OPS_P3_CLEARANCE_{BRANDS[brand_id][0]}_WORKSPACE_BEARER", "")


def preview_digest(value, field="preview_sha256"):
    if not isinstance(value, str) or not HEX.fullmatch(value):
        raise PreviewError("INVALID_PREVIEW_DIGEST", field)
    return value


def register_intent(http, brand_id, employee_id, task_id):
    """Register an isolated task with Core; an unknown outcome is never replayed here."""
    bearer = os.getenv("OPS_P3_CLEARANCE_INTENT_BEARER", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", bearer):
        raise PreviewError("CLEARANCE_INTENT_UNAVAILABLE", status=503)
    import httpx
    try:
        response = http.post("service-task-intents", headers={"Authorization": "Bearer " + bearer},
                             json={"module_id": "P3", "brand_id": brand_id, "application_id": APPLICATION,
                                   "task_id": task_id, "employee_id": employee_id}, follow_redirects=False)
    except httpx.RequestError as exc:
        raise PreviewError("CLEARANCE_INTENT_OUTCOME_UNKNOWN", status=503) from exc
    if response.status_code != 200:
        if 400 <= response.status_code < 500 and response.status_code != 408:
            raise PreviewError("CLEARANCE_INTENT_REJECTED", status=response.status_code)
        raise PreviewError("CLEARANCE_INTENT_OUTCOME_UNKNOWN", status=503)
    try:
        if len(response.content) > 65536:
            raise ValueError("response too large")
        result = response.json()
        if (not isinstance(result, dict) or not isinstance(result.get("binding_id"), str)
                or not HEX.fullmatch(result["binding_id"]) or type(result.get("revision")) is not int
                or result["revision"] < 0 or result.get("state") not in ("PENDING", "ACTIVE")):
            raise ValueError("invalid receipt")
    except (ValueError, TypeError) as exc:
        raise PreviewError("CLEARANCE_INTENT_OUTCOME_UNKNOWN", status=503) from exc
    return {"binding_id": result["binding_id"], "binding_state": result["state"], "binding_revision": result["revision"]}


def isolated_task(request, preview, brand_id, employee_id, authorizer):
    bearer = isolated_bearer(brand_id)
    if not bearer or not isinstance(employee_id, str) or not hasattr(authorizer, "core_origin"):
        raise PreviewError("RESOURCE_NOT_FOUND", status=404)
    fields(request, "request", ("operation", "task_id"),
           ("preview", "preview_sha256", "expected_revision", "execution_scope"))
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
            return task_action(request, workspace, task_id, brand_id, employee_id, preview,
                               lambda: register_intent(http, brand_id, employee_id, task_id),
                               synthetic=task_mode() == "isolated")
        except WorkspaceError as exc:
            raise PreviewError(exc.code, status=exc.status_code) from exc


def task_action(request, workspace, task_id, brand_id, employee_id, preview, register=None, *, synthetic=True):
    operation = request["operation"]
    if operation == "freeze":
        fields(request, "request", ("operation", "task_id", "preview", "preview_sha256"), ("execution_scope",))
        digest = preview_digest(request["preview_sha256"])
        scope = request.get("execution_scope")
        if "execution_scope" in request and not valid_execution_scope(scope):
            raise PreviewError("INVALID_CLEARANCE_EXECUTION_SCOPE", "execution_scope")
        current = preview(request["preview"])
        if current.get("preview_sha256") != digest or current.get("rule_version") != RULE_VERSION:
            raise PreviewError("CLEARANCE_PREVIEW_CHANGED", status=409)
        if not synthetic and (scope is None or current["mode"] != "merge" and "file" not in current):
            raise PreviewError("CLEARANCE_TASK_NOT_READY", status=409)
        if not synthetic and current["mode"] == "merge":
            collected = current.get("collection")
            if (current.get("source") != "CORE_COLLECTION" or not isinstance(collected, dict)
                    or collected.get("execution_scope") != scope
                    or not isinstance(collected.get("collection_id"), str)
                    or not SCOPE_ID.fullmatch(collected["collection_id"])):
                raise PreviewError("CLEARANCE_SOURCE_SCOPE_MISMATCH", status=409)
        plan = {"state": "FROZEN", "brand_id": brand_id, "preview_sha256": digest,
                "employee_id": employee_id, "rule_version": RULE_VERSION,
                "mode": current["mode"], "gender": current["gender"], "category_date": current["category_date"],
                "target_category": current["target_category"], "channel": current["channel"],
                "members_sha256": current["members_sha256"], "member_count": current["member_count"],
                "batches": current["batches"], "writes_performed": 0, "synthetic": synthetic}
        if scope is not None:
            # A declaration only: Core must authenticate the device, owner,
            # brand and P3 execute permission before any future dispatch.
            plan["execution_scope"] = dict(scope)
        # Preserve references already validated by preview; never persist the
        # short-lived file download authorization in the task record.
        if "file" in current:
            plan["input_file"] = current["file"]
        if "categories" in current:
            plan["source_categories"] = current["categories"]
        if "collection" in current:
            plan["source_collection_id"] = current["collection"]["collection_id"]
        view = task_summary(plan)
        row = workspace.create(task_id, employee_id, task_id, digest, plan, view)
        result = owned_task(row, task_id, brand_id, employee_id)
        if result.get("execution_scope") != scope or result["synthetic"] is not synthetic:
            raise PreviewError("CLEARANCE_TASK_SCOPE_CONFLICT", status=409)
        return result
    if operation == "read":
        fields(request, "request", ("operation", "task_id"))
        return owned_task(workspace.get(task_id), task_id, brand_id, employee_id)
    if operation == "prepare":
        fields(request, "request", ("operation", "task_id", "preview_sha256", "expected_revision"))
        digest = preview_digest(request["preview_sha256"])
        view = owned_task(workspace.get(task_id), task_id, brand_id, employee_id)
        if (type(request["expected_revision"]) is not int or request["expected_revision"] != 1
                or view["revision"] != 1 or view["state"] != "FROZEN" or view["preview_sha256"] != digest
                or "execution_scope" not in view or "employee_id" not in view or "rule_version" not in view
                or "category_date" not in view or view["synthetic"] is not synthetic):
            raise PreviewError("CLEARANCE_TASK_NOT_READY", status=409)
        if register is None:
            raise PreviewError("CLEARANCE_INTENT_UNAVAILABLE", status=503)
        return {**view, **register()}
    if not synthetic or operation not in ("simulate", "rollback"):
        raise PreviewError("INVALID_TASK_OPERATION", "operation")
    fields(request, "request", ("operation", "task_id", "preview_sha256", "expected_revision"))
    digest = preview_digest(request["preview_sha256"])
    row = workspace.get(task_id)
    view = owned_task(row, task_id, brand_id, employee_id)
    expected = request["expected_revision"]
    if type(expected) is not int or expected != view["revision"] or view["preview_sha256"] != digest:
        raise PreviewError("CLEARANCE_TASK_REVISION_CONFLICT", status=409)
    old_state, new_state = ("FROZEN", "SIMULATED") if operation == "simulate" else ("SIMULATED", "SIMULATED_ROLLBACK")
    if view["state"] != old_state or view["synthetic"] is not True:
        raise PreviewError("CLEARANCE_TASK_STATE_CONFLICT", status=409)
    payload = row["payload"]
    plan = {**payload, "state": new_state}
    plan["receipt_sha256"] = sha256(f"{task_id}\n{digest}\n{new_state}\n{expected}".encode()).hexdigest()
    return owned_task(workspace.replace(task_id, expected, plan, task_summary(plan)), task_id, brand_id, employee_id)


def task_summary(plan):
    names = ("state", "brand_id", "target_category", "channel", "preview_sha256", "members_sha256",
             "member_count", "writes_performed", "synthetic")
    result = {key: plan[key] for key in names}
    # Older isolated tasks predate these execution fields. Retain readback,
    # while leaving them visibly incomplete for any future dispatch gate.
    if "mode" in plan or "gender" in plan:
        result.update(mode=plan["mode"], gender=plan["gender"])
    for name in ("employee_id", "rule_version", "category_date", "input_file", "source_categories", "source_collection_id", "execution_scope"):
        if name in plan:
            result[name] = plan[name]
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
            or type(summary.get("synthetic")) is not bool
            or (summary["synthetic"] is False and (state != "FROZEN" or "execution_scope" not in summary))
            or type(summary.get("writes_performed")) is not int
            or summary["writes_performed"] != 0 or summary.get("preview_sha256") != digest
            or not isinstance(state, str) or transitions.get(state) != revision
            or summary.get("receipt_sha256") != receipt
            or not isinstance(batches, list) or not batches
            or not all(isinstance(batch, list) and 0 < len(batch) <= MAX_BATCH_SIZE for batch in batches)):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    if "mode" in summary or "gender" in summary:
        mode, gender = summary.get("mode"), summary.get("gender")
        target = summary["target_category"]
        brand = BRANDS[brand_id][0]
        suffix = f"新增 {brand} {gender}装" if mode == "new" else f"全部整合 {gender}"
        if mode not in ("new", "merge", "rebuild") or gender not in ("男", "女") or target[5:] != suffix:
            raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    if "category_date" in summary:
        try:
            if plan_date(summary["category_date"]) != summary["target_category"][:4]:
                raise ValueError("date mismatch")
        except (PreviewError, ValueError):
            raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503) from None
    if "employee_id" in summary and summary["employee_id"] != employee_id:
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    if "rule_version" in summary and (not isinstance(summary["rule_version"], str)
                                       or not TASK_ID.fullmatch(summary["rule_version"])):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    if "execution_scope" in summary and not valid_execution_scope(summary["execution_scope"]):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    if "source_collection_id" in summary and (not isinstance(summary["source_collection_id"], str)
                                               or not SCOPE_ID.fullmatch(summary["source_collection_id"])):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    members = [code for batch in batches for code in batch]
    if (not all(isinstance(code, str) and len(code) <= 64 and KIC_FORMAT.fullmatch(code) for code in members)
            or type(summary.get("member_count")) is not int or summary["member_count"] != len(members)
            or len(set(members)) != len(members) or summary.get("members_sha256") != member_digest(members)):
        raise PreviewError("INVALID_CLEARANCE_TASK_RECEIPT", status=503)
    return {**task_summary(payload), "task_id": task_id, "revision": revision, "application_id": APPLICATION}
