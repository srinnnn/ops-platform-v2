"""员工机只采集和上传原始导出，Functions 独立计算。"""
from hashlib import sha256
from time import sleep

from .core_files import read_bytes
from .file_archive import MAX_FILE_BYTES
from .web_device_worker import ExecutionReconciliationRequired, portable_stop_context
from .core_files import _id, _json


PREFIX = "/api/v1/brands/BAPE/prices"


def _uploaded_content(client, path, headers=None):
    with client.stream("GET", path, headers=headers) as response:
        return read_bytes(response, MAX_FILE_BYTES)


def run_bape_assignment(remote, local, assignment, *, verify_lease, portable=False, wait=sleep, notify=None):
    """Client base URLs and device credentials come from the installed agent, never the task."""
    if (local.base_url.host not in {"127.0.0.1", "localhost", "::1"}
            or local.base_url.scheme not in {"http", "https"} or local.follow_redirects):
        raise ValueError("BAPE_LOOPBACK_RUNTIME_REQUIRED")
    tid, eid = _id(assignment["task_id"]), _id(assignment["execution_id"])
    if (assignment.get("payload_ref"), assignment.get("execution_target"), assignment.get("protocol_version"),
            assignment.get("source_application"), assignment.get("message_type")) != (
            tid, "EMPLOYEE_AGENT", "1.1-draft.1", "ops-p4-review", "EXECUTION_ASSIGNMENT"):
        raise ValueError("BAPE_ASSIGNMENT_SCOPE_MISMATCH")
    headers = {"X-P4-Execution-Id": eid, "X-P4-Lease-Id": _id(assignment["lease_id"]),
               "X-P4-Fencing-Token": str(assignment["fencing_token"])}
    path = "/api/p4/v1/tasks/" + tid
    verify_lease()
    task = _json(remote.get(path + "/input", headers=headers))
    if (task["task_id"] != tid or task["execution_id"] != eid or task.get("tool") != "bape"
            or any(task[k] != assignment[k] for k in ("brand_id", "application_id"))):
        raise ValueError("BAPE_INPUT_SCOPE_MISMATCH")
    revision = task.get("progress_revision", 0)
    state = task.get("state")
    def progress(value):
        nonlocal revision, state
        if state == value or task.get("result_receipt"):
            return
        next_revision = revision + 1
        reply = _json(remote.post(path + "/progress", headers=headers, json={"status":value, "revision":next_revision}))
        if reply != {"status":value, "revision":next_revision}:
            raise ValueError("BAPE_PROGRESS_RECEIPT_MISMATCH")
        revision, state = next_revision, value

    def local_json(response):
        if response.status_code == 503 and response.json().get("detail") == "V24_SESSION_EXPIRED_RESTART_SIDECAR":
            progress("AUTH_EXPIRED")
        return _json(response)

    stop_context = portable_stop_context(remote, assignment, task) if portable else None
    status = local_json(local.get(PREFIX + "/status"))
    if status.get("brand_code") != "BAPE" or status.get("store_id") != task["shop_id"]:
        raise ValueError("BAPE_STORE_SCOPE_MISMATCH")
    if portable and (status.get("capabilities", {}).get("p4_stop_proof") is not True
            or status.get("p4_stop_proof_brand_id") != task["brand_id"]):
        raise ExecutionReconciliationRequired("BAPE_STOP_PROOF_CAPABILITY_UNAVAILABLE")
    if status.get("capabilities", {}).get("catalog_export_collection") is not True:
        progress("UNKNOWN")
        raise ValueError("BAPE_COLLECTOR_NOT_READY")
    verify_lease()
    body = {"task_id": tid}
    if portable:
        body["p4_execution"] = stop_context
    batch = local_json(local.post(PREFIX + "/captures", headers={"Idempotency-Key": tid}, json=body))
    while True:
        verify_lease()
        if (batch.get("id"), batch.get("shop_id")) != (tid, task["shop_id"]):
            raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
        if batch["phase"] == "COMPLETE":
            break
        if notify:
            notify("merchant_login" if batch["phase"] == "WAITING_FOR_USER" else "automatic")
        if batch["phase"] == "FAILED":
            if portable and batch.get("submission_started") is False:
                return {"failure": "BAPE_NO_EXPORT", "stop_context": {**stop_context, "local_run_id": tid}}
            progress("UNKNOWN")
            raise ValueError("BAPE_CAPTURE_FAILED")
        progress({"WAITING_FOR_USER": "WAITING_FOR_USER", "UNKNOWN": "UNKNOWN"}.get(batch["phase"], "RUNNING"))
        wait(2)
        batch = local_json(local.get(PREFIX + "/captures/" + tid))
    content = _uploaded_content(local, PREFIX + "/captures/" + tid + "/content")
    facts = batch["metadata"]
    if (facts["file"]["sha256"], facts["file"]["size"]) != (sha256(content).hexdigest(), len(content)):
        raise ValueError("BAPE_CAPTURE_HASH_MISMATCH")
    verify_lease()
    import json
    result = _json(remote.put(path + "/bape-capture", headers=headers,
        data={"metadata": json.dumps(facts)}, files={"file": ("capture.zip", content, "application/zip")}))
    if (result.get("task_id"), result.get("execution_id"), result.get("result_id")) != (tid, eid, tid):
        raise ValueError("BAPE_RESULT_RECEIPT_MISMATCH")
    output = result["file_archive"]["output"]
    if (output["state"] != "VERIFIED" or len(output["files"]) != 1
            or output["files"][0]["sha256"] != result["output_sha256"] or not output["files"][0].get("file_id")):
        raise ValueError("BAPE_ARCHIVE_UNCONFIRMED")
    return {key: result[key] for key in ("task_id", "execution_id", "result_id", "result_sha256")}
