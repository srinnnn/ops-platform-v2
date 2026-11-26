"""Deliver one Core-leased web task to the already paired Biore collector."""
import hashlib
import re
import time

import httpx

from .adapters import normalize_http
from .core_files import read_bytes
from .file_archive import MAX_FILE_BYTES
from .platform import digest


def _id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", value):
        raise ValueError("INVALID_WEB_TASK_ID")
    return value


def _json(response):
    response.raise_for_status()
    return response.json()


def _progress(summary):
    waiting = summary.get("login_wait") or {}
    if summary.get("auto_collection") == "WAITING_LOGIN":
        return waiting.get("source", "merchant"), "WAITING_LOGIN"
    stage = str((summary.get("collection_progress") or {}).get("stage", ""))
    gift = (summary.get("progress") or {}).get("gift_progress") or {}
    channel = "oms" if gift.get("phase") == "oms" or "oms" in stage.lower() else "merchant"
    status = summary.get("auto_collection")
    return channel, status if status in {"RUNNING", "FAILED"} else "WAITING"


def run_web_assignment(remote, local, assignment, *, verify_lease, wait=time.sleep):
    """remote is the authenticated device session. Secrets never enter run data."""
    tid = _id(assignment["task_id"])
    eid = _id(assignment["execution_id"])
    if assignment["payload_ref"] != tid or assignment["execution_target"] != "EMPLOYEE_AGENT":
        raise ValueError("WEB_ASSIGNMENT_SCOPE_MISMATCH")
    headers = {"X-P4-Execution-Id": eid, "X-P4-Lease-Id": _id(assignment["lease_id"]),
               "X-P4-Fencing-Token": str(assignment["fencing_token"])}
    path = f"/api/p4/v2/tasks/{tid}"
    verify_lease()
    data = _json(remote.get(path + "/input", headers=headers))
    uses_core_storage = data.get("workspace_storage") == "core"
    plan = data["plan"]
    if (data["task_id"] != tid or data["execution_id"] != eid
            or digest(plan) != data["standard_sha256"]
            or not data["files"] or len(data["files"]) != len(plan["artifact_ids"])
            or [row["sha256"] for row in data["files"]] != plan["artifact_ids"]):
        raise ValueError("WEB_INPUT_BINDING_MISMATCH")
    for item in data["files"]:
        sha, size = item["sha256"], item["size"]
        if (not re.fullmatch(r"[a-f0-9]{64}", sha) or type(size) is not int or not 0 < size <= MAX_FILE_BYTES
                or not isinstance(item["name"], str) or not item["name"].lower().endswith(".xlsx")
                or any(c in item["name"] for c in "/\\\r\n\x00")):
            raise ValueError("INVALID_WEB_WORKBOOK")
        with remote.stream("GET", path + "/input/files/" + sha, headers=headers) as response:
            content = read_bytes(response, size)
        if len(content) != size or hashlib.sha256(content).hexdigest() != sha:
            raise ValueError("WEB_WORKBOOK_INTEGRITY_MISMATCH")
        receipt = _json(local.post("/api/v1/import", files={"file": (item["name"], content)}))
        if receipt["artifact_id"] != sha:
            raise ValueError("LOCAL_WORKBOOK_INTEGRITY_MISMATCH")
    verify_lease()
    binding = _json(local.put(f"/api/v1/p4-web-tasks/{tid}/run", json={
        "plan": plan, "execution_id": eid, "standard_sha256": data["standard_sha256"],
    }))
    run_id, plan_id = _id(binding["run_id"]), _id(binding["plan_id"])
    local_run = f"/api/v1/runs/{run_id}"
    sent = None
    while True:
        try:
            verify_lease()
        except Exception:
            # Stop this exact local run when ownership can no longer be verified.
            summary = _json(local.get(local_run + "/status"))
            if summary["status"] == "RUNNING" and not summary.get("finalization"):
                local.post(local_run + "/stop").raise_for_status()
            raise
        summary = _json(local.get(local_run + "/status"))
        if summary["status"] != "RUNNING":
            break
        progress = _progress(summary)
        if progress != sent:
            channel, status = progress
            remote.post(path + "/progress", headers=headers, json={"execution_id": eid, "channel": channel,
                        "status": status, "plan_id": plan_id, "run_id": run_id}).raise_for_status()
            sent = progress
        wait(2)
    details = _json(local.get(f"/api/v1/p4-web-tasks/{tid}/result"))
    if details["run"]["id"] != run_id or details["run"]["plan_id"] != plan_id:
        raise ValueError("LOCAL_RUN_BINDING_MISMATCH")
    run = details["run"]
    progress = summary.get("progress") or {}
    outcomes = {"merchant": "COMPLETED" if progress.get("collection_complete") and not progress.get("failed") else "UNKNOWN",
                "oms": "COMPLETED" if run.get("gift_configuration_artifact") else "UNKNOWN"}
    for channel, status in outcomes.items():
        remote.post(path + "/progress", headers=headers, json={"execution_id": eid, "channel": channel,
                    "status": status, "plan_id": plan_id, "run_id": run_id}).raise_for_status()
    result = {**normalize_http("biore", details), "task_id": tid, "tool": "biore",
              "standard_sha256": data["standard_sha256"]}
    verify_lease()
    result_path = path + "/result-receipts/" + run_id
    receipt = remote.get(result_path, headers=headers)
    if receipt.status_code == 404:
        try:
            receipt = remote.post(path + "/results", headers=headers, json={
                "result_id": run_id, "execution_id": eid, "result": result})
            receipt.raise_for_status()
        except (httpx.TransportError, httpx.HTTPStatusError):
            receipt = remote.get(result_path, headers=headers)
    saved = _json(receipt)
    if (saved["task_id"], saved["execution_id"], saved["result_id"], saved["result_sha256"]) != (
            tid, eid, run_id, digest(result)):
        raise ValueError("REMOTE_RESULT_RECEIPT_MISMATCH")
    package_path = f"/api/v1/p4-web-tasks/{tid}/evidence-package"
    with local.stream("GET", package_path) as response:
        package = read_bytes(response, MAX_FILE_BYTES)
    verify_lease()
    sha = hashlib.sha256(package).hexdigest()
    archive = _json(remote.put(path + "/archive", content=package, headers={
        **headers, "Content-Type": "application/zip", "X-P4-Archive-Sha256": sha}))
    outputs = archive["output"]["files"]
    if len(outputs) != 1 or outputs[0]["sha256"] != sha or archive["output"]["state"] not in {"PENDING", "VERIFIED"}:
        raise ValueError("REMOTE_ARCHIVE_HANDOFF_UNCONFIRMED")
    if uses_core_storage:
        inputs = archive["inputs"]["files"]
        if (archive["inputs"]["state"] != "VERIFIED" or archive["output"]["state"] != "VERIFIED"
                or len(inputs) != 1 or inputs[0]["sha256"] != data["files"][0]["sha256"]
                or not inputs[0].get("file_id") or not outputs[0].get("file_id")
                or inputs[0]["file_id"] == outputs[0]["file_id"]):
            raise ValueError("CORE_ARCHIVE_RECEIPTS_UNCONFIRMED")
    return saved
