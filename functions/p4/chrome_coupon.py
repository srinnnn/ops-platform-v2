"""One explicitly granted Chrome coupon capture, closed against the owner's last archived review."""
from datetime import datetime, timezone
import re

from fastapi import HTTPException

from .collector_stop_receipts import SCOPES, collector_run_id
from .core_files import FileArchiveError, ServiceFileArchive, canonical, digest
from .pilot_state import CorePilotState
from .stop_proof import ID, utc_datetime


APP = "p4-rapido-review"
BINDING = "_chrome_coupon_binding"
STOP = "_chrome_coupon_stop"
LEASE_FIELDS = ("task_id", "execution_id", "employee_id", "brand_id", "application_id")
DEVICE_FIELDS = ("binding_id", "binding_generation")
SCOPE_FIELDS = (*LEASE_FIELDS, *DEVICE_FIELDS, "resource_id", "resource_generation", "lease_id", "fencing_token")


def checked_binding(ws, task, lease):
    if not ({BINDING, STOP} & task.keys() or isinstance(lease, dict) and {"chrome_rapido_coupon", *DEVICE_FIELDS} & lease.keys()):
        return None
    try:
        submission = task["_execution_submission"]
        expiry = datetime.fromisoformat(lease["lease_expires_at"].replace("Z", "+00:00"))
        now = datetime.now(timezone.utc)
        if (lease["chrome_rapido_coupon"] is not True or lease["execution_target"] != "EMPLOYEE_AGENT"
                or not ws.enrolled_review_profile or not isinstance(ws.state, CorePilotState)
                or task["summary_version"] != "p4-review-v2" or task["application_id"] != APP
                or (task["brand_id"], task["shop_id"], task["tool"]) != SCOPES[APP]
                or task["brand"] != "RAPIDO" or task["operation"] != "coupon"
                or submission["attempted"] is not True or submission["key"] != task["task_id"]
                or utc_datetime(task["dispatch_issued_at"]) > now or expiry <= now
                or any(not ID.fullmatch(lease[k]) or lease[k] != task[k] for k in LEASE_FIELDS)
                or not re.fullmatch("[0-9a-f]{32}", lease["binding_id"])
                or not re.fullmatch("autostart-[0-9a-f]{32}", lease["resource_id"])
                or not ID.fullmatch(lease["lease_id"])
                or any(type(lease[k]) is not int or lease[k] < 1 for k in
                       ("binding_generation", "resource_generation", "execution_revision", "fencing_token"))):
            raise ValueError
        binding = {key: lease[key] for key in SCOPE_FIELDS}
        if (BINDING in task or STOP in task or task.get("review_started")) and canonical(task[BINDING]) != canonical(binding):
            raise ValueError
        return binding
    except (KeyError, TypeError, ValueError, AttributeError):
        raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH") from None


def _reviewed(task):
    from .brand_review import collector_identity_facts, review_fact
    revision = task["coupon_review_revision"]
    if type(revision) is not int or revision < 1 or "coupon_review_pending" in task:
        return False
    ids = task["parameters"]["coupon_ids"]
    capture = task["coupon_capture"]
    collection = task["collection"]
    original, latest = task["result"], task["coupon_review_result"]
    reviews, checks = task["coupon_reviews"], task["coupon_checks"]
    before = {row["key"]: row for row in original["records"]}
    after = {row["key"]: row for row in latest["records"]}
    if (not ids or len(ids) != len(set(ids)) or len(ids) != len(original["records"])
            or len(ids) != len(latest["records"]) or len(ids) != len(capture["records"])
            or not (set(ids) == before.keys() == after.keys() == reviews.keys() == checks.keys())
            or collection["complete"] is not True or collection["state"] != "COMPLETE"
            or collection["recordCount"] != len(ids) or capture["collection_complete"] is not True
            or capture["task_id"] != task["task_id"] or capture["standard_sha256"] != task["standard_sha256"]
            or digest(capture) != task["capture_sha256"]
            or any(collection[k] != v for k, v in collector_identity_facts(task, capture).items())
            or latest["complete"] is not True or task["review_outcome"] != latest["outcome"]
            or latest["outcome"] != ("FAIL" if "problem" in checks.values() else "PASS")
            or canonical(task["review_result"]) != canonical(review_fact(task, latest))):
        return False
    for key in ids:
        if (checks[key] not in ("passed", "problem") or before[key]["status"] != "pending"
                or checks[key] != reviews[key]["status"] or checks[key] != after[key]["status"]
                or any(before[key][k] != reviews[key][k] or after[key][k] != reviews[key][k]
                       for k in ("data", "rules"))):
            return False
    return True


def _verified_archive(archive, task, phase, role, envelope):
    item, = phase["files"]
    content = canonical(envelope)
    if (phase["state"] != "VERIFIED" or item["role"] != role or not ID.fullmatch(item["file_id"])
            or type(item["size"]) is not int or item["size"] != len(content) or item["sha256"] != digest(envelope)
            or archive.recover(task, item) != item["file_id"]):
        raise ValueError
    return item


def stop_context(ws, task):
    """Return only verified key material context. Any incomplete revision remains occupied."""
    try:
        if BINDING not in task or not _reviewed(task):
            return None
        snapshot = ws.state.snapshot(task)
        revision = task["coupon_review_revision"]
        if (snapshot["state"] != "VERIFIED" or snapshot["output"]["revision"] != revision
                or len(task["coupon_review_archives"]) != revision
                or utc_datetime(task["deliveryFinishedAt"]) < utc_datetime(task["dispatch_issued_at"])):
            return None
        archive = ServiceFileArchive(ws.service)
        frozen = {"operation": "coupon", "files": {}, "parameters": task["parameters"],
                  "collector_identity_config": task["collector_identity_config"]}
        standard = _verified_archive(archive, task, snapshot["inputs"], "frozen_plan_source", frozen)
        if standard["sha256"] != task["standard_sha256"]:
            return None
        final = {k: task[k] for k in ("task_id", "standard_sha256", "capture_sha256",
                                     "coupon_review_revision", "coupon_reviews")}
        final.update(capture=task["coupon_capture"], result=task["coupon_review_result"])
        output = _verified_archive(archive, task, snapshot["output"], "audit_package", final)
        run_id = collector_run_id(task["task_id"], task["review_result"]["result_sha256"], output)
        return {"binding": task[BINDING], "revision": revision, "local_run_id": run_id}
    except (FileArchiveError, KeyError, TypeError, ValueError):
        return None


def recheck(ws, request, task):
    # Receipt lookups may race a lease change or a new human revision.
    latest, lease = ws.leased_with_receipt(request, task["task_id"])
    if digest(latest) != digest(task) or lease.get("chrome_rapido_coupon") is not True:
        raise HTTPException(409, "COUPON_REVIEW_REVISION_CONFLICT")


def pin_stop(ws, task, proof_hash):
    # A subsequent edit would make the proof refer to a previous result. Serialize
    # approval and closure via the same Core workspace revision as owner edits.
    def record(current):
        if digest(current) != digest(task) or current.get(STOP, proof_hash) != proof_hash:
            raise HTTPException(409, "COUPON_REVIEW_REVISION_CONFLICT")
        current[STOP] = proof_hash
    ws.state.mutate(task["task_id"], record)
