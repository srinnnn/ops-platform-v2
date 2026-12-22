"""One employee-approved RAPIDO coupon read, closed against the last human revision."""
from datetime import datetime, timezone
from hashlib import sha256
import re

from fastapi import HTTPException

from .collector_stop_receipts import collector_run_id, SCOPES
from .core_files import canonical, digest, ServiceFileArchive
from .pilot_state import CorePilotState
from .stop_proof import ID, HEX256, utc_datetime

APP = "p4-rapido-review"
FLAG = "chrome_rapido_coupon"
BINDING = "_chrome_coupon_binding"
STOP = "_chrome_coupon_stop"
OWNER = ("task_id", "employee_id", "execution_id", "brand_id", "application_id")
DEVICE = ("binding_id", "binding_generation")
FIELDS = (*OWNER, *DEVICE, "resource_id", "resource_generation", "lease_id", "fencing_token")


def checked_binding(ws, task, lease):
    if not (BINDING in task or STOP in task or isinstance(lease, dict) and FLAG in lease):
        return None
    try:
        submission = task["_execution_submission"]
        scope = ws.scopes[task["brand_id"], task["application_id"], task["shop_id"]]
        identity = {"merchant_subject": scope["merchant_subject"],
                    "expected_shop": {"internal_scope": task["shop_id"], **scope["external_shop"]}}
        now = datetime.now(timezone.utc)
        if (not isinstance(lease, dict) or lease[FLAG] is not True or "chrome_bape_price" in lease
                or not ws.enrolled_review_profile or not isinstance(ws.state, CorePilotState)
                or task["summary_version"] != "p4-review-v2" or task["application_id"] != APP
                or (task["brand_id"], task["shop_id"], task["tool"]) != SCOPES[APP]
                or task["collector_identity_config"] != identity
                or task["brand"] != "RAPIDO" or task["operation"] != "coupon" or "export_confirmed" in task
                or not re.fullmatch("[0-9a-f]{32}", task["task_id"])
                or submission["attempted"] is not True or submission["key"] != task["task_id"]
                or submission["due_at"] is not None or utc_datetime(task["dispatch_issued_at"]) > now
                or not ws.stop_proof_verifier.supports(task) or lease["execution_target"] != "EMPLOYEE_AGENT"
                or datetime.fromisoformat(lease["lease_expires_at"].replace("Z", "+00:00")) <= now
                or any(not ID.fullmatch(lease[k]) or lease[k] != task[k] for k in OWNER)
                or not re.fullmatch("[0-9a-f]{32}", lease["binding_id"])
                or not re.fullmatch("autostart-[0-9a-f]{32}", lease["resource_id"])
                or not ID.fullmatch(lease["lease_id"]) or lease["resource_generation"] != 1
                or any(type(lease[k]) is not int or lease[k] < 1 for k in
                       ("binding_generation", "resource_generation", "execution_revision", "fencing_token"))):
            raise ValueError
        binding = {k: lease[k] for k in FIELDS}
        if (BINDING in task or STOP in task or task.get("review_started")) and canonical(task[BINDING]) != canonical(binding):
            raise ValueError
        return binding
    except (KeyError, TypeError, ValueError, AttributeError):
        raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH") from None


def recheck(ws, request, task):
    current = ws.leased(request, task["task_id"])
    if BINDING not in current or digest(current) != digest(task):
        raise HTTPException(409, "COUPON_TASK_CHANGED")


def validate_packet(task, body):
    ids = task["parameters"]["coupon_ids"]
    identity = body.get("platform_identity")
    if (set(body) != {"task_id", "standard_sha256", "operation", "collection_complete", "records", "platform_identity"}
            or not isinstance(identity, dict) or identity.get("coupon_ids") != ids or len(body["records"]) != len(ids)):
        raise HTTPException(422, "INVALID_COUPON_CAPTURE")
    for coupon_id, row in zip(ids, body["records"]):
        fields, schema = row.get("fields"), row.get("pageSchema")
        if (row.get("url") != "https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=" + coupon_id
                or set(row) - {"url", "number", "publicationStatus", "fields", "warnings", "pageSchema"}
                or not isinstance(fields, dict) or not isinstance(schema, list)
                or any(not isinstance(fields.get(key), str) or not fields[key].strip()
                       or not any(isinstance(entry, dict) and entry.get("label") == key for entry in schema)
                       for key in ("优惠券名称", "优惠券类型"))):
            raise HTTPException(422, "INVALID_COUPON_CAPTURE")
    if identity.get("source_url") != body["records"][-1]["url"]:
        raise HTTPException(409, "COLLECTOR_IDENTITY_MISMATCH")


def stop_context(ws, task):
    """Verify the latest archived bytes and the exact reviewed coupon set before signing or closing."""
    try:
        revision = task["coupon_review_revision"]
        checks, reviews = task["coupon_checks"], task["coupon_reviews"]
        ids = task["parameters"]["coupon_ids"]
        archive = ws.state.snapshot(task)
        output = archive["output"]
        file, = output["files"]
        result, fact = task["coupon_review_result"], task["review_result"]
        package = dict(task_id=task["task_id"], standard_sha256=task["standard_sha256"],
                       capture_sha256=task["capture_sha256"], capture=task["coupon_capture"],
                       result=result, coupon_review_revision=revision, coupon_reviews=reviews)
        content = canonical(package)
        if (BINDING not in task or "coupon_review_pending" in task or type(revision) is not int or revision < 1
                or set(checks) != set(ids) or set(reviews) != set(ids) or len(set(ids)) != len(ids)
                or any(checks[k] not in ("passed", "problem") or reviews[k]["status"] != checks[k] for k in ids)
                or len(result["records"]) != len(ids) or {str(r["key"]): r["status"] for r in result["records"]} != checks
                or fact["producer"] != "FUNCTIONS" or fact["complete"] is not True or result["complete"] is not True
                or fact["outcome"] not in ("PASS", "FAIL") or result["outcome"] != fact["outcome"]
                or fact["standard_sha256"] != task["standard_sha256"] or fact["result_sha256"] != digest(result)
                or fact["capture_sha256"] != task["capture_sha256"] or digest(task["coupon_capture"]) != task["capture_sha256"]
                or archive["state"] != "VERIFIED" or archive["inputs"]["state"] != "VERIFIED"
                or archive["coupon_history"][0]["state"] != "VERIFIED" or output["state"] != "VERIFIED"
                or output["revision"] != revision or len(task["coupon_review_archives"]) != revision
                or not ID.fullmatch(file["file_id"]) or not HEX256.fullmatch(file["sha256"])
                or type(file["size"]) is not int or file["size"] != len(content)
                or file["sha256"] != sha256(content).hexdigest() or ServiceFileArchive(ws.service).recover(task, file) != file["file_id"]):
            raise ValueError
        return {"binding": task[BINDING], "revision": revision, "capture_sha256": task["capture_sha256"],
                "local_run_id": collector_run_id(task["task_id"], fact["result_sha256"], file)}
    except (KeyError, IndexError, TypeError, ValueError):
        raise HTTPException(409, "STOP_PROOF_OUTPUT_UNCONFIRMED") from None


def receipt(task):
    return {k: task.get(k) for k in (*OWNER, "tool", "shop_id", "operation", "standard_sha256", "capture_sha256")}


def result(ws, task):
    # The extension needs progress and the proof inputs, never employee comments,
    # archived packet contents or the history of previous reviewer decisions.
    public = receipt(task)
    checks = task.get("coupon_checks", {})
    revision = task.get("coupon_review_revision", 0)
    public.update({key: task[BINDING][key] for key in DEVICE}, stop_ready=False, coupon_checks=checks,
                  coupon_review_pending="coupon_review_pending" in task, coupon_review_revision=revision)
    if (STOP not in task and not public["coupon_review_pending"] and revision > 0
            and all(status in ("passed", "problem") for status in checks.values())):
        context = stop_context(ws, task)
        archive = ws.state.snapshot(task)
        output = archive["output"]
        file, = output["files"]
        public.update(stop_ready=True, local_run_id=context["local_run_id"],
                      review_result={k: task["review_result"][k] for k in
                                     ("producer", "standard_sha256", "capture_sha256", "result_sha256")},
                      file_archive={"state": archive["state"], "output": {"state": output["state"],
                                    "files": [{k: file[k] for k in ("file_id", "sha256", "size")}]}})
    return public
