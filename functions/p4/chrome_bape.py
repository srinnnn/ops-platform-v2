"""One confirmed BAPE store-22 export, tied to the original Core device lease."""
from dataclasses import dataclass, fields
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import re

from fastapi import HTTPException

from .core_files import FileArchiveError, ServiceFileArchive, canonical, digest
from .file_archive import MAX_FILE_BYTES
from .pilot_state import CorePilotState
from .stop_proof import HEX256, ID, utc_datetime

LEASE_FIELDS = ("task_id", "execution_id", "employee_id", "brand_id", "application_id")
DEVICE_FIELDS = ("binding_id", "binding_generation")
SCOPE_FIELDS = (*LEASE_FIELDS, *DEVICE_FIELDS, "resource_id", "resource_generation", "lease_id", "fencing_token")

BRAND = "b3fcfcc319ba669fae2a92780cc62601"
APP = "p4-bape-price-verification"
SHOP = "22"
STORE = "Bape商城"
CONTRACT = "BAPE_STORE22_V1"
BINDING = "_chrome_bape_binding"
BASELINE = "_chrome_bape_baseline"
STOP = "_chrome_bape_stop"
REJECTION = "_chrome_bape_rejection"
EXPORT_REJECTED = "BAPE_EXPORT_REJECTED"
PROCESSING = "_chrome_bape_processing"
UPLOAD_STARTED = "_chrome_bape_upload_started"
ARCHIVE_REF = "_chrome_bape_archive_ref"
ARCHIVE_PAIR = "02fb2602cb3f410e231b0f798c3b0d323c0a6857f812796b6b4dc70e817f34e9"
ARCHIVE_EXPORT = "a054920f537d4de66d34435096541dc3d2b1aac8529ab9bef74567dbd77edaac"
ARCHIVE_CAPTURE = "58c814ba3f894ce4df56545bc636d116515c7abc9bde78d36eda1fe21214507a"
SNAPSHOT_FLAG = "bape_export_snapshot"
# Frozen original workbook, inventory, confirmed column mapping and status snapshot.
SNAPSHOT_INPUTS = "aa2b786f672062a8d1241155aa98e51141a8c54697bcd66e4ba9dc248a1183a5"
EXPORT_WINDOW = timedelta(seconds=120)
# The browser transfer timeout is 120 seconds. Leave the normal 60-second
# review budget for server work before permitting recovery of the same packet.
PROCESSING_WINDOW = timedelta(seconds=120 + 60)
FLAG = "chrome_bape_price"
CAPTURE_LIMIT = 64 << 20
PACKAGE_LIMIT = 128 << 20
NUMBER = re.compile("[1-9][0-9]{0,29}")
INTENT_LIMIT = 65536 - 1024


@dataclass(frozen=True)
class ExportObservation:
    export_id: str
    exported_at: str
    observed_at: str
    selling: int
    warehouse: int
    skus: int
    observed_selling: int
    observed_warehouse: int
    observed_skus: int

    def report(self):
        return dict(export_id=self.export_id, exported_at=self.exported_at, observed_at=self.observed_at,
                    on_sale_delta=self.observed_selling - self.selling, sku_delta=self.observed_skus - self.skus,
                    changed_items_verified=False, catalog_products=self.selling + self.warehouse, catalog_skus=self.skus)


# Shanghai SIT, store 22. Only the later aggregate counts were observed.
OBSERVATION = ExportObservation("59009", "2026-12-23T16:21:05+08:00", "2026-12-23T19:38:14+08:00",
                                8807, 8535, 209732, 8808, 8534, 209725)


def snapshot_inputs(task):
    return digest([task["standard_sha256"], task["bape_inventory_sha256"], task["parameters"],
                   task["bape_snapshot_sha256"]])


def browser_creation(ws, task):
    """A missing browser profile must not route new store-22 orders to an employee agent."""
    if (task.get("brand_id"), task.get("application_id"), task.get("shop_id")) != (BRAND, APP, SHOP):
        return False
    if (not ws.enrolled_review_profile or not isinstance(ws.state, CorePilotState)
            or ws.service is None or not ws.stop_proof_verifier.supports(task)):
        raise HTTPException(503, "BAPE_BROWSER_REVIEW_UNAVAILABLE")
    return True


def archive_hash(*parts):
    return sha256("/".join(parts).encode()).hexdigest()


def archive_deadline(value):
    # Core may select the earlier database login deadline, serialized in Shanghai time.
    if isinstance(value, str) and re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?\+08:00", value):
        return datetime.fromisoformat(value).astimezone(timezone.utc)
    return utc_datetime(value)


def check_expiry(task, lease, expiry, now):
    if "archive_only" not in lease:
        if expiry <= now or ARCHIVE_REF in task or {"archive_ref", "archive_expires_at", SNAPSHOT_FLAG} & lease.keys():
            raise ValueError
        return
    ref = lease["archive_ref"]
    if SNAPSHOT_FLAG in lease and (lease[SNAPSHOT_FLAG] is not True or snapshot_inputs(task) != SNAPSHOT_INPUTS):
        raise ValueError
    if "result" in task:
        result = task["result"]
        if (("export_snapshot" in result) != (SNAPSHOT_FLAG in lease)
                or SNAPSHOT_FLAG in lease and canonical(result["export_snapshot"]) != canonical(OBSERVATION.report())):
            raise ValueError
    if (lease["archive_only"] is not True or expiry > now
            or not now < archive_deadline(lease["archive_expires_at"]) <= now + timedelta(hours=2)
            or archive_hash(task["task_id"], task["execution_id"]) != ARCHIVE_PAIR
            or not re.fullmatch("[0-9a-f]{32}", ref) or task.get(ARCHIVE_REF, ref) != ref
            or (UPLOAD_STARTED in task) != (ARCHIVE_REF in task)
            or task.get("bape_export_started") is not True or task.get("progress_revision") != 1
            or task.get("progress_status") != "RUNNING" or not HEX256.fullmatch(task["bape_snapshot_sha256"])
            or not HEX256.fullmatch(task["bape_intent_sha256"]) or BASELINE not in task
            or task.get(PROCESSING, {}).get("rejected") or {REJECTION, "no_export_proof", "failure_reason"} & task.keys()
            or "capture_sha256" in task and archive_hash(task["capture_sha256"]) != ARCHIVE_CAPTURE
            or "result_receipt" in task and ("capture_sha256" not in task or ARCHIVE_REF not in task)):
        raise ValueError


def archive_route(request, prefix, task, lease):
    if not isinstance(lease, dict) or "archive_only" not in lease:
        return
    path = f"{prefix}/tasks/{task['task_id']}/"
    routes = {"GET": ("input", "bape-result"), "PUT": ("bape-capture",),
              "POST": ("stop-credential", "stop-proof")}
    snapshot = lease.get(SNAPSHOT_FLAG, False)
    if (lease.get(FLAG) is not True or lease["archive_only"] is not True or BINDING not in task
            or getattr(request.state, SNAPSHOT_FLAG, snapshot) is not snapshot
            or request.url.path not in {path + suffix for suffix in routes.get(request.method, ())}
            or any(k.startswith("x-p4-bape-") or k in ("x-p4-no-export", "x-p4-not-sent-intent")
                   for k in request.headers)
            or request.method == "POST" and not task.get("result_receipt")):
        raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH")
    setattr(request.state, SNAPSHOT_FLAG, snapshot)


def checked_binding(ws, task, lease):
    if not ({BINDING, STOP, "export_confirmed", "bape_export_started", "bape_inventory_sha256"} & task.keys()
            or isinstance(lease, dict) and (FLAG in lease or "archive_only" in lease or SNAPSHOT_FLAG in lease)):
        return None
    if (task.get("export_confirmed") is not True or not re.fullmatch("[a-f0-9]{32}", task["task_id"])
            or not isinstance(lease, dict) or "chrome_rapido_coupon" in lease
            or (task.get("bape_export_started") or task.get("result_receipt")) and (
                BINDING not in task or not isinstance(task.get("bape_inventory_sha256"), str)
                or not HEX256.fullmatch(task["bape_inventory_sha256"]))
            or not ws.stop_proof_verifier.supports(task)):
        raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH")
    try:
        submission = task["_execution_submission"]
        expiry = datetime.fromisoformat(lease["lease_expires_at"].replace("Z", "+00:00"))
        now = datetime.now(timezone.utc)
        check_expiry(task, lease, expiry, now)
        if (lease[FLAG] is not True or lease["execution_target"] != "EMPLOYEE_AGENT"
                or not ws.enrolled_review_profile or not isinstance(ws.state, CorePilotState)
                or task["summary_version"] != "p4-review-v2" or task["application_id"] != APP
                or (task["brand_id"], task["shop_id"], task["tool"]) != (BRAND, SHOP, "bape")
                or task["brand"] != "BAPE" or task["operation"] != "price_review"
                or submission["attempted"] is not True or submission["key"] != task["task_id"]
                or utc_datetime(task["dispatch_issued_at"]) > now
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


def recheck(ws, request, task):
    current, lease = ws.leased_with_receipt(request, task["task_id"])
    binding = checked_binding(ws, current, lease)
    if lease.get(FLAG) is not True or digest({**current, BINDING: binding}) != digest(task):
        raise HTTPException(409, "BAPE_TASK_CHANGED")


def original(ws, task):
    try:
        phase = ws.state.snapshot(task)["inputs"]
        item, = phase["files"]
        if (phase["state"] != "VERIFIED" or item["role"] != "frozen_plan_source"
                or not ID.fullmatch(item["file_id"]) or item["sha256"] != task["standard_sha256"]
                or not HEX256.fullmatch(item["sha256"]) or type(item["size"]) is not int
                or not 0 < item["size"] <= MAX_FILE_BYTES
                or ServiceFileArchive(ws.service).recover(task, item) != item["file_id"]):
            raise ValueError
        return item
    except (KeyError, TypeError, ValueError, FileArchiveError):
        raise HTTPException(409, "ORIGINAL_RECEIPT_REQUIRED") from None


def task_input(ws, task):
    original(ws, task)
    result = ws.public(task)
    result.pop("parameters", None)
    for key in ("result", "review_outcome", "review_result", "result_receipt"):
        result.pop(key, None)
    if "bape_snapshot_sha256" in task:
        result["bape_snapshot_sha256"] = task["bape_snapshot_sha256"]
    result.update({k: task[BINDING][k] for k in DEVICE_FIELDS},
                  chrome_bape_price=True, store_name=STORE, contract_version=CONTRACT,
                  stop_proof_required=True, bape_export_started=task.get("bape_export_started") is True)
    return result


def valid_baseline(ids):
    return (type(ids) is list and all(NUMBER.fullmatch(item) for item in ids)
            and len(set(ids)) == len(ids))


def intent_hash(task, intent):
    from .tools.bape.original.catalog_exports import CatalogExportIntent
    try:
        if set(intent) != {field.name for field in fields(CatalogExportIntent)}:
            raise ValueError
        spec = CatalogExportIntent(**intent)
        baseline = spec.baseline_ids
        submitted = utc_datetime(spec.submitted_after)
        if (spec.run_id != task["task_id"] or spec.brand_code != "BAPE" or spec.store_id != SHOP
                or spec.store_name != STORE or spec.contract_version != CONTRACT
                or spec.exclusive_operator is not True or spec.container_format != "ZIP"
                or not NUMBER.fullmatch(spec.operator_id) or not valid_baseline(baseline)
                or type(spec.expected_products) is not int or not 0 < spec.expected_products <= 200_000
                or type(spec.expected_skus) is not int or not 0 < spec.expected_skus <= 2_000_000
                or type(spec.expected_parts) is not int or spec.expected_parts != (spec.expected_products + 9999) // 10000
                or submitted < utc_datetime(task["dispatch_issued_at"]) - timedelta(seconds=5)
                or submitted > datetime.now(timezone.utc) + timedelta(seconds=30)):
            raise ValueError
        if len(canonical(intent)) > INTENT_LIMIT:
            raise ValueError
        return digest(intent)
    except (KeyError, ValueError, TypeError, OverflowError):
        raise HTTPException(422, "BAPE_EXPORT_INTENT_INVALID") from None


def progress(ws, task, wire):
    start = wire.get("bape_export_started")
    intent = wire.pop("bape_intent", None)
    inventory = wire.get("bape_inventory_sha256")
    if start is None and intent is None and inventory is None and "bape_snapshot_sha256" not in wire:
        return
    if (BINDING not in task or start is not True or wire["status"] != "RUNNING" or intent is None
            or not isinstance(inventory, str) or not HEX256.fullmatch(inventory)):
        raise HTTPException(409, "BAPE_EXPORT_CONFIRMATION_REQUIRED")
    original(ws, task)
    wire["bape_intent_sha256"] = intent_hash(task, intent)
    return intent


def bind_progress(current, verified, wire, intent):
    if BINDING not in verified:
        return
    if (STOP in current or current.get("export_confirmed") is not True or current["revision"] != verified["revision"]
            or current.get(BINDING, verified[BINDING]) != verified[BINDING]
            or current.get("standard_sha256") != verified["standard_sha256"]):
        raise HTTPException(409, "BAPE_TASK_CHANGED")
    current[BINDING] = verified[BINDING]
    if wire.get("bape_export_started"):
        if current.get("bape_export_started"):
            raise HTTPException(409, "BAPE_EXPORT_ALREADY_STARTED")
        current.update(bape_export_started=True, bape_intent_sha256=wire["bape_intent_sha256"],
                       bape_inventory_sha256=wire["bape_inventory_sha256"], bape_submitted_after=intent["submitted_after"],
                       bape_intent_registered_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"))
        if "bape_snapshot_sha256" in wire:
            current["bape_snapshot_sha256"] = wire["bape_snapshot_sha256"]
            ids = intent["baseline_ids"]
            current[BASELINE] = {"ids": ids, "sha256": digest([wire["bape_intent_sha256"], ids])}


def begin_upload(ws, task, *, archive_ref=None):
    """Fence a not-sent proof on Core before reading even a partial multipart body."""
    if STOP in task or "no_export_proof" in task or task.get("bape_export_started") is not True:
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    if archive_ref is not None and (UPLOAD_STARTED in task or "bape_intent_registered_at" not in task):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    if UPLOAD_STARTED in task or "bape_intent_registered_at" not in task:
        return task

    def record(current):
        if digest(current) != digest(task):
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        current[UPLOAD_STARTED] = True
        if archive_ref is not None:
            current[ARCHIVE_REF] = archive_ref

    return ws.state.mutate(task["task_id"], record)


def check_export_record(export_id, baseline, submitted, created, downloaded):
    if (not NUMBER.fullmatch(export_id) or export_id in baseline
            or not timedelta(seconds=-5) <= created - submitted <= EXPORT_WINDOW
            or downloaded < max(submitted, created) or downloaded > datetime.now(timezone.utc) + timedelta(seconds=30)):
        raise ValueError("BAPE_EXPORT_RECEIPT_INVALID")


def check_capture(task, facts, *, export_snapshot=False):
    if (task.get("bape_export_started") is not True or STOP in task or "no_export_proof" in task
            or not isinstance(facts, dict) or task.get("bape_intent_sha256") != intent_hash(task, facts.get("intent"))):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    intent, file = facts["intent"], facts["file"]
    if ARCHIVE_REF in task and (archive_hash(task["task_id"], task["execution_id"], file["task_id"]) != ARCHIVE_EXPORT
                                or archive_hash(file["sha256"]) != ARCHIVE_CAPTURE):
        raise HTTPException(409, "BAPE_CAPTURE_IMMUTABLE")
    submitted = utc_datetime(intent["submitted_after"])
    created, downloaded = utc_datetime(file["created_at"]), utc_datetime(file["downloaded_at"])
    if export_snapshot:
        ids = intent["baseline_ids"]
        if (ARCHIVE_REF not in task or snapshot_inputs(task) != SNAPSHOT_INPUTS
                or file["task_id"] != OBSERVATION.export_id or created != datetime.fromisoformat(OBSERVATION.exported_at)
                or task[BASELINE] != {"ids": ids, "sha256": digest([task["bape_intent_sha256"], ids])}):
            raise ValueError("BAPE_EXPORT_RECEIPT_INVALID")
    check_export_record(file["task_id"], intent["baseline_ids"], submitted, created, downloaded)
    if not file["file_name"].lower().endswith(".zip") or len(file["file_name"]) > 204:
        raise ValueError("BAPE_EXPORT_RECEIPT_INVALID")


def available(task):
    if PROCESSING not in task:
        return
    pending = task[PROCESSING]
    try:
        if not HEX256.fullmatch(pending["binding"]):
            raise ValueError
        if pending.get("rejected"):
            raise HTTPException(422, "BAPE_CAPTURE_INVALID")
        if datetime.now(timezone.utc) - utc_datetime(pending["at"]) < PROCESSING_WINDOW:
            raise HTTPException(409, "BAPE_CAPTURE_PROCESSING")
    except (ValueError, KeyError, TypeError):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT") from None


def claim(ws, request, task, binding, facts, sha, size):
    """Reserve expensive processing on Core, including across different listener instances."""
    check_capture(task, facts, export_snapshot=getattr(request.state, SNAPSHOT_FLAG, False))
    file = facts["file"]
    if (facts.get("collection_complete") is not True or file["sha256"] != sha
            or type(file["size"]) is not int or file["size"] != size
            or type(file["workbook_count"]) is not int or file["workbook_count"] != facts["intent"]["expected_parts"]):
        raise ValueError("BAPE_CAPTURE_INVALID")
    recheck(ws, request, task)

    def reserve(current):
        available(current)
        if (digest(current) != digest(task) or current.get(PROCESSING, {}).get("binding", binding) != binding):
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        current[PROCESSING] = {"binding": binding, "at": datetime.now(timezone.utc).isoformat()}

    return ws.state.mutate(task["task_id"], reserve)


def reject(ws, request, task, file):
    recheck(ws, request, task)

    def record(current):
        if digest(current) != digest(task):
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        current[PROCESSING].update(rejected=True, export_id=file["task_id"], export_sha256=file["sha256"])
        current["state"] = "UNKNOWN"

    ws.state.mutate(task["task_id"], record)


def rejection_context(ws, request, task, lease):
    """Only a post-export inventory change or a durable rejection can close without a report."""
    headers = request.headers
    names = ("X-P4-Bape-Failure", "X-P4-Bape-Intent", "X-P4-Bape-Capture",
             "X-P4-Bape-Export-Id", "X-P4-Bape-Snapshot", "X-P4-Bape-Created-At", "X-P4-Bape-Downloaded-At")
    if not any(name in headers for name in names):
        if REJECTION in task:
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        return None
    reason, intent, capture, export_id, after, created_at, downloaded_at = (headers.get(name, "") for name in names)
    changed = reason == "INVENTORY_CHANGED"
    if (not isinstance(lease, dict) or lease.get(FLAG) is not True or BINDING not in task
            or task.get("bape_export_started") is not True
            or type(task.get("progress_revision")) is not int or task["progress_revision"] < 1
            or any(len(headers.getlist(name)) != 1 for name in names[:4])
            or any(len(headers.getlist(name)) != int(changed) for name in names[4:])
            or "X-P4-No-Export" in headers or "X-P4-Not-Sent-Intent" in headers
            or reason not in ("INVENTORY_CHANGED", "CAPTURE_REJECTED")
            or not HEX256.fullmatch(intent) or intent != task.get("bape_intent_sha256")
            or not NUMBER.fullmatch(export_id) or not HEX256.fullmatch(capture)
            or task.get("review_outcome") is not None or "output" in task["_pilot_archive"]
            or {"no_export_proof", "bape_not_sent_intent_sha256", "bape_not_sent_proof", "capture_sha256",
                "bape_capture_binding", "result", "review_result", "result_receipt", "collection", "review_started",
                "timing", "executionFinishedAt", "deliveryFinishedAt"} & task.keys()):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    rejection = dict(reason=reason, intent_sha256=intent, export_id=export_id,
                     export_sha256=capture, after_sha256=after)
    replay = (task.get("state") == "FAILED" and task.get("failure_reason") == EXPORT_REJECTED
              and task.get(REJECTION) == rejection and isinstance(task.get(STOP), str)
              and HEX256.fullmatch(task[STOP]))
    if not replay and (task.get("state") != ("RUNNING" if changed else "UNKNOWN")
                       or {STOP, REJECTION, "failure_reason"} & task.keys()):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    snapshot, pending = task.get("bape_snapshot_sha256"), task.get(PROCESSING)
    receipt = {}
    try:
        submitted = utc_datetime(task["bape_submitted_after"])
        registered = utc_datetime(task["bape_intent_registered_at"])
        dispatched = utc_datetime(task["dispatch_issued_at"])
        if (registered < dispatched or submitted < dispatched - timedelta(seconds=5)
                or submitted > registered + timedelta(seconds=30) or registered > datetime.now(timezone.utc)
                or "bape_snapshot_sha256" in task and not HEX256.fullmatch(snapshot)):
            raise ValueError
        if changed:
            baseline = task[BASELINE]
            ids = baseline["ids"]
            if ({UPLOAD_STARTED, PROCESSING} & task.keys() or not snapshot
                    or not HEX256.fullmatch(after) or after == snapshot
                    or not valid_baseline(ids) or len(canonical(ids)) > INTENT_LIMIT
                    or baseline["sha256"] != digest([intent, ids])
                    or any(not re.fullmatch(r".*\.[0-9]{3}Z", t) for t in (created_at, downloaded_at))):
                raise ValueError
            check_export_record(export_id, ids, submitted, utc_datetime(created_at), utc_datetime(downloaded_at))
            receipt = {"baseline_sha256": baseline["sha256"], "created_at": created_at, "downloaded_at": downloaded_at}
        elif (task.get(UPLOAD_STARTED) is not True or not isinstance(pending, dict)
                or pending.get("rejected") is not True or not HEX256.fullmatch(pending["binding"])
                or pending["export_id"] != export_id or pending["export_sha256"] != capture
                or not registered <= utc_datetime(pending["at"]) <= datetime.now(timezone.utc)):
            raise ValueError
    except (KeyError, ValueError, TypeError, OverflowError):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT") from None
    original(ws, task)
    return {"binding": task[BINDING], "failure": EXPORT_REJECTED, "rejection": rejection,
            **({"export_receipt": receipt} if changed else {}),
            "progress_revision": task["progress_revision"],
            "inventory": task["bape_inventory_sha256"], "snapshot": snapshot, "processing": pending,
            "submitted_after": task["bape_submitted_after"], "registered_at": task["bape_intent_registered_at"]}


def pin_rejection(ws, request, task, context, proof_hash):
    recheck(ws, request, task)

    def record(current):
        if digest(current) != digest(task) or current.get(STOP, proof_hash) != proof_hash:
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        current[STOP] = proof_hash
        current[REJECTION] = context["rejection"]
        current.update(state="FAILED", failure_reason=EXPORT_REJECTED)

    ws.state.mutate(task["task_id"], record)


def not_sent_intent(request, lease, *, no_export):
    if "X-P4-Not-Sent-Intent" not in request.headers:
        return None
    declaration = request.headers.getlist("X-P4-Not-Sent-Intent")
    if (not no_export or lease.get(FLAG) is not True or len(declaration) != 1
            or not HEX256.fullmatch(declaration[0])
            or request.headers.getlist("X-P4-No-Export") not in ([], ["true"])):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    return declaration[0]


def _not_sent_context(task, intent):
    # A lost Core ACK permits replay of the exact signed failure only.
    prior = task.get("no_export_proof")
    replay = (task.get("state") == "FAILED" and task.get("failure_reason") == "BAPE_NO_EXPORT"
              and isinstance(prior, str) and HEX256.fullmatch(prior)
              and prior == task.get(STOP) == task.get("bape_not_sent_proof")
              and task.get("bape_not_sent_intent_sha256") == intent)
    if (task.get("bape_export_started") is not True or task.get("bape_intent_sha256") != intent
            or task.get("review_outcome") is not None or "output" in task["_pilot_archive"]
            or {"collection", "review_result", "review_started", "timing", "executionFinishedAt",
                "deliveryFinishedAt"} & task.keys()
            or not replay and (task.get("state") not in ("RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED")
                               or {STOP, "failure_reason", "no_export_proof", "bape_not_sent_proof",
                                   "bape_not_sent_intent_sha256"} & task.keys())):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
    try:
        submitted = utc_datetime(task["bape_submitted_after"])
        registered = utc_datetime(task["bape_intent_registered_at"])
        dispatched = utc_datetime(task["dispatch_issued_at"])
        if (registered < dispatched or submitted < dispatched - timedelta(seconds=5)
                or submitted > registered + timedelta(seconds=30)):
            raise ValueError
    except (KeyError, ValueError, OverflowError):
        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT") from None
    if datetime.now(timezone.utc) - max(submitted, registered) <= EXPORT_WINDOW:
        raise HTTPException(409, "BAPE_NOT_SENT_WINDOW_OPEN")
    return {"reason": "BAPE_NOT_SENT", "intent": intent, "inventory": task["bape_inventory_sha256"],
            "submitted_after": task["bape_submitted_after"], "registered_at": task["bape_intent_registered_at"]}


def stop_context(ws, task, *, no_export=False, not_sent=None):
    """Bind the key to the specific cancellation conditions or verified archive."""
    original(ws, task)
    context = {"binding": task[BINDING], "no_export": no_export}
    snapshot = ws.state.snapshot(task)
    if no_export:
        if ({UPLOAD_STARTED, PROCESSING, "bape_capture_binding", "capture_sha256", "result", "result_receipt"} & task.keys()
                or snapshot["output"]["state"] != "NOT_STAGED"):
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        if not_sent is not None:
            context.update(_not_sent_context(task, not_sent))
        elif {"bape_export_started", "bape_intent_sha256", "bape_inventory_sha256", "bape_submitted_after",
              "bape_intent_registered_at", "bape_not_sent_intent_sha256", "bape_not_sent_proof"} & task.keys():
            raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
        return context
    try:
        item, = snapshot["output"]["files"]
        result, fact, receipt = task["result"], task["review_result"], task["result_receipt"]
        if (snapshot["state"] != "VERIFIED" or snapshot["output"]["state"] != "VERIFIED"
                or task.get("bape_export_started") is not True or "no_export_proof" in task
                or not HEX256.fullmatch(task["bape_capture_binding"]) or not HEX256.fullmatch(task["bape_intent_sha256"])
                or not HEX256.fullmatch(task["capture_sha256"]) or not HEX256.fullmatch(item["sha256"])
                or item["role"] != "audit_package" or item["name"] != "bape-verification.zip"
                or not ID.fullmatch(item["file_id"]) or item["sha256"] != result["output_sha256"]
                or type(item["size"]) is not int or not 0 < item["size"] <= PACKAGE_LIMIT
                or item["size"] != result["output_size"] or result["source_sha256"] != task["standard_sha256"]
                or task["collection"]["complete"] is not True or task["collection"]["state"] != "COMPLETE"
                or type(task["collection"]["recordCount"]) is not int or task["collection"]["recordCount"] <= 0
                or task["collection"]["fileCount"] != 1
                or task["review_outcome"] != result["outcome"]
                or fact != {"producer": "FUNCTIONS", "complete": result["complete"], "outcome": result["outcome"],
                            "result_sha256": digest(result), "standard_sha256": task["standard_sha256"],
                            "capture_sha256": task["capture_sha256"]}
                or receipt != {"task_id": task["task_id"], "result_id": task["task_id"],
                               "execution_id": task["execution_id"], "result_sha256": fact["result_sha256"]}
                or not utc_datetime(task["dispatch_issued_at"]) <= utc_datetime(task["executionFinishedAt"])
                           <= utc_datetime(task["deliveryFinishedAt"])
                or ServiceFileArchive(ws.service).recover(task, item) != item["file_id"]):
            raise ValueError
        return {**context, "result": receipt, "file": item, "capture": task["bape_capture_binding"],
                "capture_sha256": task["capture_sha256"], "intent": task["bape_intent_sha256"],
                "inventory": task["bape_inventory_sha256"]}
    except (KeyError, TypeError, ValueError, FileArchiveError):
        raise HTTPException(409, "STOP_PROOF_OUTPUT_UNCONFIRMED") from None


def result_receipt(ws, request, task):
    stop_context(ws, task)
    recheck(ws, request, task)
    return {**task["result_receipt"], "local_run_id": task["task_id"], "capture_sha256": task["capture_sha256"],
            "brand_id": task["brand_id"], "application_id": task["application_id"],
            "output_sha256": task["result"]["output_sha256"], "file_archive": ws.state.snapshot(task),
            **{k: task[BINDING][k] for k in DEVICE_FIELDS}}
