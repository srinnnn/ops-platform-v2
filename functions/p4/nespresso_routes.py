"""Enrolled Nespresso price reviews. The employee device never receives the workbook."""
from datetime import date
from hashlib import sha256
from io import BytesIO
import re
from time import perf_counter
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from fastapi import Form, Header, HTTPException, Request, UploadFile
from starlette.concurrency import run_in_threadpool

from .brand_review import review_fact
from .collector_stop_receipts import NESPRESSO_APP, nespresso_scope
from .core_files import FileArchiveError, ServiceFileArchive, canonical, digest, file_scope
from .file_archive import ArchiveFile, MAX_FILE_BYTES
from .nespresso_device import STATUSES, validate_capture
from .nespresso_engine import _read, inspect_nespresso, review_nespresso
from .pilot import XLSX, safe_name
from .pilot_state import stamp
from .rituals_enrollment import IDENTITY, lease_binding, receipt
from .stop_proof import strict_json


def validate_scope(row):
    brand, shop, tool = nespresso_scope()
    required = dict(brand="Nespresso", brand_id=brand, shop_id=shop, tool=tool,
                    operation="price_review", application_id=NESPRESSO_APP,
                    workspace_secret_env="OPS_P4_NESPRESSO_WORKSPACE_SECRET")
    if (set(row) - required.keys() - {"label"}
            or any(row.get(k) != v for k, v in required.items())):
        raise ValueError("INVALID_NESPRESSO_SCOPE")


def validate_task(task):
    brand, shop, tool = nespresso_scope()
    if (task.get("summary_version") != "p4-review-v2" or task.get("operation") != "price_review"
            or (task["brand_id"], task["shop_id"], task["tool"]) != (brand, shop, tool)
            or not re.fullmatch("[a-f0-9]{32}", task["task_id"])
            or task.get("plan_sha256") != digest(task["parameters"])
            or task["parameters"].get("source_sha256") != task.get("standard_sha256")):
        raise HTTPException(404, "TASK_NOT_FOUND")


def confirmed(raw, parameters):
    values = strict_json(parameters)
    if (not isinstance(values, dict) or values.keys() != {
            "mapping", "source_sha256", "statuses", "start_date", "end_date"}
            or values["source_sha256"] != sha256(raw).hexdigest()):
        raise ValueError()
    mapping, statuses = values["mapping"], values["statuses"]
    if (not isinstance(mapping, dict)
            or set(mapping) - {"sheet", "headerRow", "nameColumn", "priceColumn", "idColumn", "fallbackNameColumn"}
            or not isinstance(statuses, list) or not statuses or not set(statuses) <= set(STATUSES)
            or len(statuses) != len(set(statuses))
            or not all(re.fullmatch("[0-9]{4}-[0-9]{2}-[0-9]{2}", values[k]) for k in ("start_date", "end_date"))
            or not date(1900, 1, 1) <= date.fromisoformat(values["start_date"]) <= date.fromisoformat(values["end_date"])
            or not _read(raw, {**mapping, "mode": "mapped"})["rows"]):
        raise ValueError()
    return values


def plan(task):
    return {"shop_id": task["shop_id"], **{k: task["parameters"][k] for k in ("statuses", "start_date", "end_date")}}


def leased(ws, request, tid):
    task, lease = ws.leased_with_receipt(request, tid)
    if task["tool"] != "nespresso":
        raise HTTPException(404, "TASK_NOT_FOUND")
    inputs = ws.state.snapshot(task)["inputs"]
    if (inputs["state"] != "VERIFIED" or len(inputs["files"]) != 1
            or inputs["files"][0]["sha256"] != task["standard_sha256"]):
        raise HTTPException(409, "ORIGINAL_RECEIPT_REQUIRED")
    return task, lease_binding(lease)


def compute(task, standard, facts):
    validate_capture(facts, plan(task))
    if facts["records"]:
        checked = review_nespresso(standard, source_sha256=task["standard_sha256"],
                                   mapping=task["parameters"]["mapping"],
                                   capture={**facts, "collection_complete": True})
    else:
        checked = {"counts": {}, "csv": "\ufeff本次未采集到适用的闪降活动价\r\n"}
    counts = checked["counts"]
    complete = bool(counts) and set(counts) <= {"一致", "价格不一致"}
    outcome = "FAIL" if counts.get("价格不一致") else "PASS" if complete else "INCOMPLETE"
    data = BytesIO()
    with ZipFile(data, "w") as archive:
        for name, value in (("capture.json", canonical(facts)), ("review.csv", checked["csv"].encode())):
            archive.writestr(ZipInfo(name), value, compress_type=ZIP_DEFLATED)
    content = data.getvalue()
    if len(content) > MAX_FILE_BYTES:
        raise HTTPException(413, "FILE_SIZE_LIMIT")
    result = dict(counts=counts, complete=complete, outcome=outcome, output_size=len(content),
                  output_sha256=sha256(content).hexdigest())
    return result, content


def rebuild_package(task, item, service):
    """Only reconstruct a missing Core object for the exact frozen input and original capture."""
    validate_task(task)
    facts = task["_nespresso_pending_capture"]
    result = task["result"]
    if (digest(facts) != task["capture_sha256"]
            or digest(result) != task["result_receipt"]["result_sha256"]
            or result["output_sha256"] != item["sha256"] or result["output_size"] != item["size"]):
        raise FileArchiveError("STAGED_FILE_CHANGED")
    source = task["_pilot_archive"]["inputs"]["files"][0]
    standard = service.read_original(file_scope(task), source["operation_id"],
                                     expected_size=source["size"], expected_sha256=task["standard_sha256"])
    restored, content = compute(task, standard, facts)
    if restored != result:
        raise FileArchiveError("STAGED_FILE_CHANGED")
    return content


def reconcile(ws, request, task, binding):
    if task.get("result") and ws.state.snapshot(task)["output"]["state"] == "PENDING":
        ws.state.retry(task, ServiceFileArchive(ws.service))
        task, active = leased(ws, request, task["task_id"])
        if binding != active:
            raise HTTPException(409, "NESPRESSO_LEASE_CHANGED")
    return task


def submit(ws, request, tid, raw):
    task, binding = leased(ws, request, tid)
    try:
        packet = strict_json(raw)
        if (not isinstance(packet, dict) or packet.keys() != {
                "task_id", "execution_id", "standard_sha256", "plan_sha256", "captures"}
                or any(packet[k] != task[k] for k in packet if k != "captures")):
            raise ValueError()
        facts = packet["captures"]
        pin = digest(facts)
    except (KeyError, TypeError, ValueError, RecursionError):
        raise HTTPException(422, "NESPRESSO_CAPTURE_INVALID") from None
    if task.get("review_started"):
        if task.get("capture_sha256") != pin:
            raise HTTPException(409, "NESPRESSO_CAPTURE_IMMUTABLE")
        return receipt(ws, reconcile(ws, request, task, binding))
    item = ws.state.snapshot(task)["inputs"]["files"][0]
    standard = ws.service.read_original(file_scope(task), item["operation_id"],
                                        expected_size=item["size"], expected_sha256=task["standard_sha256"])
    started = perf_counter()
    try:
        result, content = compute(task, standard, facts)
    except (TypeError, ValueError, KeyError, RecursionError):
        raise HTTPException(422, "NESPRESSO_CAPTURE_INVALID") from None
    elapsed = round((perf_counter() - started) * 1000)
    fact = review_fact({**task, "capture_sha256": pin}, result)
    checked, active = leased(ws, request, tid)
    if active != binding or checked["plan_sha256"] != task["plan_sha256"]:
        raise HTTPException(409, "NESPRESSO_LEASE_CHANGED")

    def reserve(current):
        if (current.get("review_started") or current.get("execution_id") not in (None, checked["execution_id"])
                or current["plan_sha256"] != checked["plan_sha256"]):
            raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
        current.update(execution_id=checked["execution_id"], review_started=True, state="ARCHIVE_PENDING",
                       capture_sha256=pin, _nespresso_binding=binding, _nespresso_pending_capture=facts,
                       result=result, review_result=fact,
                       review_outcome=result["outcome"], executionFinishedAt=stamp(),
                       timing=dict(executionMs=elapsed, deliveryMs=None),
                       result_receipt=dict(result_id=tid, result_sha256=fact["result_sha256"]),
                       collection=dict(state="COMPLETE", complete=True, recordCount=len(facts["records"]), fileCount=1))

    archive = ws.state.stage(checked, "output", pin, ArchiveFile(
        "result", "audit_package", "nespresso-review.zip", "application/zip", content),
        ServiceFileArchive(ws.service), reserve=reserve)
    if archive["state"] != "VERIFIED":
        raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
    saved, _ = leased(ws, request, tid)
    return receipt(ws, saved)


def install(app, ws, prefix, read_body):
    base = prefix + "/nespresso"

    def authorize(request, brand, app_id, shop, file):
        owner = ws.employee(request, brand, app_id, shop, "nespresso", "execute")
        ws.employee(request, brand, app_id, shop, "nespresso", "file.upload")
        name = safe_name(file.filename, ".xlsx")
        raw = file.file.read(MAX_FILE_BYTES + 1)
        if not raw or len(raw) > MAX_FILE_BYTES:
            raise HTTPException(413, "FILE_SIZE_LIMIT")
        return owner, name, raw

    @app.post(base + "/inspection")
    def inspect(request: Request, file: UploadFile, brand_id: str = Form(), application_id: str = Form(),
                shop_id: str = Form(), sheet: str | None = Form(None), header_row: int = Form(1)):
        _, _, raw = authorize(request, brand_id, application_id, shop_id, file)
        try:
            return inspect_nespresso(raw, sheet=sheet, header_row=header_row)
        except (ValueError, KeyError, TypeError, IndexError):
            raise HTTPException(422, "INVALID_WORKBOOK") from None

    @app.post(base + "/tasks", status_code=201)
    def create(request: Request, file: UploadFile, brand_id: str = Form(), application_id: str = Form(),
               shop_id: str = Form(), parameters: str = Form(max_length=8192),
               idempotency_key: str = Header(min_length=1, max_length=160)):
        owner, name, raw = authorize(request, brand_id, application_id, shop_id, file)
        ws.employee(request, brand_id, application_id, shop_id, "nespresso", "view")
        try:
            params = confirmed(raw, parameters)
        except (ValueError, KeyError, TypeError, IndexError, RecursionError):
            raise HTTPException(422, "NESPRESSO_INVALID_PARAMETERS") from None
        fields = dict(brand="Nespresso", brand_id=brand_id, application_id=application_id, shop_id=shop_id,
                      tool="nespresso", operation="price_review", pilot=1, parameters=params,
                      standard_sha256=params["source_sha256"], plan_sha256=digest(params))
        task = ws.state.create(owner, digest([brand_id, application_id, shop_id, idempotency_key]), fields)
        validate_task(task)
        tid = task["task_id"]
        if ws.state.snapshot(task)["inputs"]["state"] != "VERIFIED":
            ws.authority.bind(request, task)
            archive = ws.stage(task, "inputs", tid, ArchiveFile("original", "frozen_plan_source", name, XLSX, raw))
            if archive["inputs"]["state"] != "VERIFIED":
                raise HTTPException(503, "ORIGINAL_RECEIPT_PENDING")
        return ws.detail(request, tid)

    @app.get(base + "/tasks/{tid}/input")
    def task_input(request: Request, tid: str):
        task, _ = leased(ws, request, tid)
        if task.get("review_started"):
            raise HTTPException(409, "REVIEW_ALREADY_STARTED")
        return {k: task[k] for k in (*IDENTITY, "standard_sha256", "plan_sha256")} | plan(task) | {
            "stop_proof_required": True}

    @app.post(base + "/tasks/{tid}/device-captures")
    async def captures(request: Request, tid: str):
        return await run_in_threadpool(submit, ws, request, tid, await read_body(request))

    @app.get(base + "/tasks/{tid}/collector-result")
    def readback(request: Request, tid: str):
        task, binding = leased(ws, request, tid)
        if not task.get("review_started") and not task.get("capture_sha256") and not task.get("result"):
            scope = {k: task[k] for k in ("task_id", "execution_id", "standard_sha256", "plan_sha256")}
            raise HTTPException(409, {**scope, "code": "NESPRESSO_CAPTURE_NOT_RECEIVED"})
        task = reconcile(ws, request, task, binding)
        receipt(ws, task)
        public = ws.public(task)
        return {key: public[key] for key in (*IDENTITY, "standard_sha256", "capture_sha256",
                                             "state", "file_archive", "review_result", "result")}
