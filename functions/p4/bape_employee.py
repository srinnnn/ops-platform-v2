"""Run a leased, store-bound VERIFY assignment through the installed V24 Windows API."""
from hashlib import sha256
from time import sleep

from .bape_pilot import validate_parameters, validate_result
from .core_files import read_bytes
from .file_archive import MAX_FILE_BYTES
from .platform import digest
from .web_device_worker import ExecutionReconciliationRequired, portable_stop_context
from .web_employee import _id, _json


PREFIX = "/api/v1/brands/BAPE/prices"


def _uploaded_content(client, path, headers=None):
    with client.stream("GET", path, headers=headers) as response:
        return read_bytes(response, MAX_FILE_BYTES)


def run_bape_assignment(remote, local, assignment, *, verify_lease, portable=False, wait=sleep):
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
    proof_context = portable_stop_context(remote, assignment, task) if portable else None
    mapping = validate_parameters(task["parameters"])["mapping"]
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

    status = local_json(local.get(PREFIX + "/status"))
    if status.get("brand_code") != "BAPE" or status.get("store_id") != task["shop_id"]:
        raise ValueError("BAPE_STORE_SCOPE_MISMATCH")
    if portable and (status.get("capabilities", {}).get("p4_stop_proof") is not True
                     or status.get("p4_stop_proof_brand_id") != task["brand_id"]):
        raise ExecutionReconciliationRequired("BAPE_STOP_PROOF_CAPABILITY_UNAVAILABLE")
    if status.get("capabilities", {}).get("catalog_export_verification") is not True:
        progress("UNKNOWN")
        raise ValueError("BAPE_V24_VERIFICATION_NOT_READY")
    content = _uploaded_content(remote, path + "/input/content", headers)
    source_hash = sha256(content).hexdigest()
    if task["standard_sha256"] != source_hash:
        raise ValueError("BAPE_INPUT_HASH_MISMATCH")
    key = {"Idempotency-Key": tid}
    verify_lease()
    upload = local_json(local.post(PREFIX + "/files", files={"file": ("target.xlsx", content)}, headers=key))
    if (upload.get("brand_code"), upload.get("sha256"), upload.get("size")) != ("BAPE", source_hash, len(content)):
        raise ValueError("BAPE_LOCAL_FILE_MISMATCH")
    file_id = _id(upload["file_id"])
    verify_lease()
    start_body = {"file_id": file_id, "mapping": mapping, "exclusions": {}}
    if proof_context is not None:
        start_body["p4_execution"] = proof_context
    batch = local_json(local.post(PREFIX + "/verifications", headers=key, json=start_body))
    bid = _id(batch["id"])
    while True:
        verify_lease()
        if (batch.get("id"), batch.get("brand_code"), batch.get("store_id"), batch.get("source_hash"),
                batch.get("request", {}).get("mode"), batch.get("request", {}).get("file_id")) != (
                bid, "BAPE", task["shop_id"], source_hash, "VERIFY", file_id):
            raise ValueError("BAPE_LOCAL_VERIFICATION_MISMATCH")
        if validate_parameters({"mapping": batch["request"].get("mapping")})["mapping"] != mapping:
            raise ValueError("BAPE_LOCAL_MAPPING_MISMATCH")
        run = batch["verification_run"]
        if run.get("source_kind") != "BACKEND_CATALOG_EXPORT":
            raise ValueError("BAPE_EVIDENCE_SOURCE_MISMATCH")
        if run["phase"] == "COMPLETE":
            break
        if run["phase"] in {"FAILED", "BLOCKED"}:
            progress("UNKNOWN")
            raise ValueError("BAPE_V24_VERIFICATION_" + run["phase"])
        phase = {"WAITING_FOR_OPERATOR": "WAITING_FOR_USER", "EXPORT_CONFIRMATION_UNKNOWN": "UNKNOWN"}
        progress(phase.get(run["phase"], "RUNNING"))
        wait(2)
        batch = local_json(local.get(PREFIX + "/batches/" + bid))
    run_id = _id(run["id"])
    reports = PREFIX + "/verifications/" + run_id + "/reports/"
    summary = local_json(local.get(reports + "summary"))
    if (summary.get("brand_code"), summary.get("source_hash"), summary.get("run_id"), summary.get("batch_id")) != (
            "BAPE", source_hash, run_id, bid):
        raise ValueError("BAPE_LOCAL_REPORT_MISMATCH")
    content = _uploaded_content(local, reports + "details")
    output_hash = sha256(content).hexdigest()
    details = {k: summary[k] for k in ("matched_skus", "different_skus", "compared_skus", "issues", "input_rows")}
    details.update(source_sha256=source_hash, verification_result=summary["result"],
                   output_sha256=output_hash, output_size=len(content))
    validate_result(task, details)
    verify_lease()
    result = _json(remote.post(path + "/results", json={"result_id": run_id, "details": details}, headers=headers))
    if (result.get("task_id"), result.get("execution_id"), result.get("result_id"), result.get("result_sha256")) != (
            tid, eid, run_id, digest(details)):
        raise ValueError("BAPE_RESULT_RECEIPT_MISMATCH")
    verify_lease()
    archived = _json(remote.put(path + "/archive/output", headers={**headers, "Content-Type": "text/csv",
        "X-P4-Filename": "verification.csv", "X-P4-SHA256": output_hash}, content=content))
    output = archived["output"]
    if (output.get("state") != "VERIFIED" or len(output["files"]) != 1
            or output["files"][0]["sha256"] != output_hash or not output["files"][0].get("file_id")):
        raise ValueError("BAPE_ARCHIVE_UNCONFIRMED")
    return result
