"""Enrolled Biore source collection. The server alone applies the frozen plan."""
from datetime import datetime, timezone
from time import perf_counter
from hashlib import sha256

import httpx
from fastapi import HTTPException, Request
from starlette.concurrency import run_in_threadpool

from .collector_stop_receipts import SCOPES, collector_run_id
from .core_files import canonical, digest, file_scope
from .file_archive import ArchiveFile, MAX_FILE_BYTES
from .stop_proof import MAX_PROOF_BYTES, strict_json
from .tools.biore.app.backend.biore_review.engine import evaluate
from .tools.biore.app.backend.biore_review.models import PlanInput
from .tools.biore.app.backend.biore_review.oms_gifts import entry_rules, validate_oms
from .tools.biore.app.backend.biore_review.seller_prices import ENDPOINT, LABEL, validate_price
from .web_authority import APP, BRAND
from .web_workspace import archive_snapshot

SHOP = "碧柔官方旗舰店"
SCOPE = dict(brand="Biore", application_id=APP, brand_id=BRAND, tool="biore",
             shop_id=SCOPES[APP][1], operation="review", calculation_owner="functions",
             workspace_secret_env="OPS_P4_BIORE_WORKSPACE_SECRET")
IDENTITY = ("task_id", "execution_id", "brand_id", "application_id", "shop_id", "tool", "operation",
            "standard_sha256")
BASE = "/api/p4/v2/tasks/{tid}"


def frozen(task):
    preview = task["_workspace"]["preview"]
    plan = preview["plan"]
    pin = digest(plan)
    if (any(task.get(k) != SCOPE[k] for k in (*IDENTITY[2:-1], "calculation_owner"))
            or task.get("pilot") != 1 or plan["shop_name"] != SHOP
            or task["standard_sha256"] != pin or preview["standard"] != task["standard"]
            or task["standard"]["sha256"] != pin or task["standard"]["standard_id"] != task["source"]["sha256"]
            or preview["input_manifest_ref"] != task["input_manifest_ref"]
            or digest(["task:" + task["task_id"], pin]) != task["input_manifest_ref"]
            or task["_workspace"]["archive"]["inputs"]["state"] != "VERIFIED"):
        raise HTTPException(409, "BIORE_FROZEN_SCOPE_MISMATCH")
    return PlanInput.model_validate(plan)


def calculate(task, packet):
    plan = frozen(task)
    if (not isinstance(packet, dict) or set(packet) != {"task_id", "standard_sha256", "execution_id", "facts"}
            or any(packet[k] != task[k] for k in ("task_id", "standard_sha256", "execution_id"))):
        raise HTTPException(409, "BIORE_TASK_MISMATCH")
    facts = packet["facts"]
    from .biore_device import validate_sources
    validate_sources(facts, {entry.item_id for entry in plan.entries})
    by_item = {}
    for row in facts["merchant"]:
        data = dict(item_id=row["item_id"], price_receipt=row["price_receipt"],
                    seller_session=row["seller_session"], price_source="seller_common", label=LABEL,
                    account_mode="seller")
        validate_price(data, row["item_id"], row["captured_at"], started_at=task["dispatch_issued_at"])
        by_item[row["item_id"]] = (data, row["captured_at"], row["shop_name"])
    observations = []
    for entry in plan.entries:
        data, captured, shop = by_item[entry.item_id]
        observations.append(dict(entry_id=entry.id, module="price", source_url=ENDPOINT, complete=True,
                                 captured_at=captured, shop_name=shop, data=dict(data, sku_id=entry.sku_id)))
    activities = validate_oms(facts["oms"], plan, {"started_at": task["dispatch_issued_at"]})
    configuration = entry_rules(activities)
    configuration["captured_at"] = facts["oms"]["after_pages"][-1]["received_at"]
    report = evaluate(plan, observations, {}, gift_configuration=configuration)
    # Price and order gifts cannot attest coupon/stock/fixed-gift coverage.
    return {"outcome": "UNKNOWN", "complete": False, "report": report}


def _closed(authority, request, task, archive):
    """The workspace knows the archive before Core has accepted the stop proof."""
    try:
        output, = archive["output"]["files"]
        source, = archive["inputs"]["files"]
        fact = task["review_result"]
        if (task["state"] != "INCOMPLETE" or not task.get("execution_id")
                or archive["state"] != "VERIFIED" or archive["output"]["state"] != "VERIFIED"
                or archive["inputs"]["state"] != "VERIFIED" or source["sha256"] != task["source"]["sha256"]
                or source["file_id"] != task["source"]["file_id"] or source["file_id"] == output["file_id"]
                or not output["file_id"] or not output["sha256"] or not fact["result_sha256"]
                or fact["producer"] != "FUNCTIONS" or fact["complete"] is not False or fact["outcome"] != "UNKNOWN"
                or fact["standard_sha256"] != task["standard_sha256"]
                or fact["capture_sha256"] != task["capture_sha256"]):
            return False
        if "_workspace" in task and digest(task["_workspace"]["device_result"]) != fact["result_sha256"]:
            return False
        expected = dict(task_id=task["task_id"], execution_id=task["execution_id"],
                        source_application="ops-p4-review", dispatch_state="EXECUTION_COMPLETED",
                        closure_state="RECEIVED", result_ref=task["task_id"], result_sha256=fact["result_sha256"],
                        output_file_id=output["file_id"], output_sha256=output["sha256"])
        receipt = authority.read_execution(request, task)
        return (isinstance(receipt, dict) and type(receipt.get("revision")) is int and receipt["revision"] > 0
                and all(receipt.get(k) == v for k, v in expected.items()))
    except (KeyError, TypeError, ValueError, HTTPException, httpx.HTTPError):
        return False


def employee_view(authority, request, task, row):
    """Filter only employee responses, never the leased collector result or the stored projection."""
    archive = row.get("file_archive") or {}
    if not (task.get("capture_sha256") or archive.get("state") == "VERIFIED"
            or task.get("state") in ("INCOMPLETE", "COMPLETED", "ARCHIVE_PENDING")):
        return row
    if _closed(authority, request, task, archive):
        return row
    row = {**row, "state": "UNKNOWN", "execution_state": "UNKNOWN", "review_outcome": None,
           "findings": [], "result_file_id": None, "deliveryFinishedAt": None,
           "timing": {**row.get("timing", {}), "deliveryMs": None},
           "archive_state": "PARTIAL", "file_archive": {"state": "PENDING", "inputs": archive.get("inputs"),
                                                       "output": {"state": "PENDING", "files": []}}}
    row.pop("review_result", None)
    return row


def install(app, authority, service, verifier, leased, mutate, archive_result, read_body):
    def authorized(request, tid):
        task = leased(request, tid, collector=True)
        if not verifier.supports(task):
            raise HTTPException(403, "BIORE_SCOPE_UNAVAILABLE")
        frozen(task)
        return task

    @app.get(BASE + "/collector-context")
    def context(request: Request, tid: str):
        task = authorized(request, tid)
        if task.get("capture_sha256") or task["state"] not in ("QUEUED", "RUNNING", "SCHEDULED"):
            raise HTTPException(409, "BIORE_COLLECTION_ALREADY_STARTED")
        plan = frozen(task)
        return {k: task[k] for k in IDENTITY} | dict(
            stop_proof_required=True, shop_name=SHOP, phase_start=plan.phase_start, phase_end=plan.phase_end,
            item_ids=sorted({entry.item_id for entry in plan.entries}))

    def finish(task, request):
        payload = task["_workspace"]
        tid = task["task_id"]
        result = payload.get("device_result")
        if not result:
            if (task["state"] in ("QUEUED", "RUNNING", "SCHEDULED")
                    and not task.get("capture_sha256") and "device_facts" not in payload
                    and "device_result" not in payload and "output" not in payload.get("archive", {})):
                raise HTTPException(409, {"code": "BIORE_CAPTURE_NOT_RECEIVED",
                                          **{k: task[k] for k in ("task_id", "execution_id", "standard_sha256")}})
            raise HTTPException(503, "BIORE_CAPTURE_PENDING")
        if (task.get("capture_sha256") != digest(payload["device_facts"])
                or task["review_result"]["result_sha256"] != digest(result)):
            raise HTTPException(409, "BIORE_RESULT_MISMATCH")
        if archive_snapshot(payload)["state"] != "VERIFIED":
            raw = canonical({k: task[k] for k in IDENTITY} | {
                "facts": payload["device_facts"], "result": result})
            archive_result(task, ArchiveFile("result", "audit_package", "biore-review.json",
                                             "application/json", raw), tid, sha256(raw).hexdigest())
        task = authorized(request, tid)
        return {k: task[k] for k in (*IDENTITY, "state", "capture_sha256", "review_result")} | {
            "result": result, "file_archive": archive_snapshot(task["_workspace"])}

    def submit(request, tid, raw):
        task = authorized(request, tid)
        try:
            packet = strict_json(raw)
            pin = digest(packet["facts"])
            if task.get("capture_sha256"):
                if pin != task["capture_sha256"] or any(packet[k] != task[k] for k in
                                                        ("task_id", "standard_sha256", "execution_id")):
                    raise HTTPException(409, "BIORE_CAPTURE_CONFLICT")
                return finish(task, request)
            started = perf_counter()
            result = calculate(task, packet)
            elapsed = round((perf_counter() - started) * 1000)
            finished = datetime.now(timezone.utc).isoformat()
            if len(canonical({"packet": packet, "result": result})) + 1024 > MAX_FILE_BYTES:
                raise HTTPException(413, "FILE_SIZE_LIMIT")
        except (KeyError, TypeError, ValueError, AttributeError, IndexError, OverflowError, RecursionError) as exc:
            raise HTTPException(422, "BIORE_INVALID_EVIDENCE") from exc

        def reserve(current, payload):
            if (current.get("capture_sha256") or current["state"] not in ("QUEUED", "RUNNING", "SCHEDULED")
                    or any(current[k] != task[k] for k in IDENTITY)):
                raise HTTPException(409, "BIORE_CAPTURE_CONFLICT")
            payload.update(device_facts=packet["facts"], device_result=result)
            current.update(capture_sha256=pin, state="ARCHIVE_PENDING", executionFinishedAt=finished,
                           calculation_ms=elapsed,
                           progress={"merchant":"COMPLETED", "oms":"COMPLETED"},
                           collection=dict(state="COMPLETE", complete=True,
                                           recordCount=len(packet["facts"]["merchant"]), fileCount=None),
                           review_result=dict(producer="FUNCTIONS", complete=False, outcome="UNKNOWN",
                                              capture_sha256=pin, standard_sha256=task["standard_sha256"],
                                              result_sha256=digest(result)))

        authorized(request, tid)
        return finish(mutate(tid, reserve), request)

    @app.post(BASE + "/collector-captures")
    async def capture(request: Request, tid: str):
        await run_in_threadpool(authorized, request, tid)
        return await run_in_threadpool(submit, request, tid, await read_body(request, 3 * 1024 * 1024))

    @app.get(BASE + "/collector-result")
    def result(request: Request, tid: str):
        return finish(authorized(request, tid), request)

    @app.post(BASE + "/stop-proof")
    async def stop(request: Request, tid: str):
        raw = await read_body(request, MAX_PROOF_BYTES)
        return await run_in_threadpool(certify, request, tid, raw)

    def certify(request, tid, raw):
        task = authorized(request, tid)
        archive = archive_snapshot(task["_workspace"])
        if archive["state"] != "VERIFIED" or task["state"] != "INCOMPLETE":
            raise HTTPException(409, "BIORE_OUTPUT_UNCONFIRMED")
        output = archive["output"]["files"][0]
        pin = digest(task["_workspace"]["device_result"])
        if pin != task["review_result"]["result_sha256"]:
            raise HTTPException(409, "BIORE_RESULT_MISMATCH")
        lease = authority.lease(request, task)
        scope = {k: task[k] for k in ("task_id", "execution_id", "application_id", "brand_id")} | {
            k: lease[k] for k in ("resource_id", "resource_generation", "lease_id", "fencing_token")}
        try:
            expected = dict(scope, store_id=task["shop_id"], input_sha256=task["standard_sha256"],
                            local_run_id=collector_run_id(tid, pin, output))
            proof = verifier.verify(strict_json(raw), expected, dispatched_at=task["dispatch_issued_at"])
        except (ValueError, TypeError, KeyError) as exc:
            raise HTTPException(422, "STOP_PROOF_NOT_VERIFIED") from exc
        scope.pop("task_id")
        ack = service.certify_review_stop(file_scope(task), dict(scope, result_id=tid, result_sha256=pin,
            output_file_id=output["file_id"], output_sha256=output["sha256"], proof_sha256=proof))
        if ack != dict(task_id=tid, execution_id=task["execution_id"], proof_sha256=proof):
            raise HTTPException(503, "STOP_PROOF_RECEIPT_MISMATCH")
        return dict(ack, state="RECORDED")
