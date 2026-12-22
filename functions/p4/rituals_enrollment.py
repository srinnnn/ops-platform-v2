"""Rituals PDF standards and leased two-channel collection in the enrolled profile."""
from datetime import datetime, timezone
import re
from time import perf_counter, time

import httpx
from fastapi import HTTPException, Request
from starlette.concurrency import run_in_threadpool

from .core_files import FileArchiveError, ServiceFileArchive
from .file_archive import ArchiveFile, MAX_FILE_BYTES
from .pilot_state import CorePilotState, stamp
from .platform import canonical, digest
from .stop_proof import HEX256, ID, strict_json, utc_datetime

SCOPE = {
    "brand": "Rituals", "brand_id": "6fda585d42e1e842fcdc26a34888c3be",
    "tool": "rituals", "operation": "price", "application_id": "rituals-price-audit",
    "shop_id": "sit-rituals-review", "workspace_secret_env": "OPS_P4_RITUALS_WORKSPACE_SECRET",
}
IDENTITY = ("task_id", "execution_id", "brand_id", "application_id", "shop_id", "tool", "operation")
CHROME = "chrome_rituals_price"
WECHAT_SEARCH = "batch-v2"
OWNER = ("task_id", "execution_id", "employee_id", "brand_id", "application_id")
DEVICE = ("binding_id", "binding_generation", "resource_id", "resource_generation", "lease_id", "fencing_token")


def validate_scope(row):
    shops = row.get("channel_shops")
    if (set(row) - SCOPE.keys() - {"label", "channel_shops"}
            or any(row.get(k) != v for k, v in SCOPE.items())
            or not isinstance(shops, dict) or set(shops) != {"mini_program", "wechat_shop"}
            or not isinstance(shops["mini_program"], str) or not re.fullmatch("[0-9]{1,64}", shops["mini_program"])
            or not isinstance(shops["wechat_shop"], str) or not re.fullmatch("wx[a-f0-9]{16}", shops["wechat_shop"])):
        raise ValueError("INVALID_RITUALS_SCOPE")


def validate_task(ws, task):
    from .rituals_routes import check_standard
    if (task.get("summary_version") != "p4-review-v2" or task.get("operation") != "price"
            or not re.fullmatch("[a-f0-9]{32}", task["task_id"])
            or not task.get("parameters", {}).get("pdf_confirmation")):
        raise HTTPException(404, "TASK_NOT_FOUND")
    scope = ws.scopes[(task["brand_id"], task["application_id"], task["shop_id"])]
    if task["parameters"].get("channel_shops") != scope["channel_shops"]:
        raise HTTPException(409, "RITUALS_CHANNEL_SHOPS_CHANGED")
    check_standard(task)


def require_ready(ws, task):
    original = ws.state.snapshot(task)["inputs"]
    if (not task.get("collection_issued_at") or not task.get("pdf_confirmation_sha256")
            or not task.get("pdf_sources") or original["state"] != "VERIFIED"
            or len(original["files"]) != 1 or original["files"][0]["sha256"] != task["standard_sha256"]):
        raise HTTPException(409, "RITUALS_CONFIRMATION_RECEIPT_REQUIRED")
    if not ws.stop_proof_verifier.supports(task):
        raise HTTPException(503, "STOP_PROOF_TRUST_UNAVAILABLE")


def confirmed_result(row, execution, *, summary):
    """Require a match between the closed Core execution and this exact archive."""
    archive = row.get("file_archive") or {}
    output = archive.get("output") or {}
    files = output.get("files") or []
    fact = row.get("review_result") or {}
    receipt = row.get("result_receipt") or {}
    outcomes = ("PASS", "FAIL", "INCOMPLETE")
    if row.get("tool") == "bape" and row.get("export_confirmed") is True:
        outcomes = ("PASS", "FAIL") if fact.get("complete") else ("UNKNOWN",)
        if receipt.get("task_id") != row["task_id"] or receipt.get("execution_id") != row.get("execution_id"):
            return False
    if (execution.get("closure_state") != "RECEIVED" or execution["execution_id"] != row.get("execution_id")
            or execution.get("result_ref") != row["task_id"] or receipt.get("result_id") != row["task_id"]
            or archive.get("state") != "VERIFIED" or output.get("state") != "VERIFIED" or len(files) != 1
            or not files[0].get("file_id") or files[0]["file_id"] != execution.get("output_file_id")
            or not files[0].get("sha256") or files[0]["sha256"] != execution.get("output_sha256")
            or fact.get("producer") != "FUNCTIONS" or fact.get("outcome") not in outcomes
            or fact["outcome"] != row.get("review_outcome") or type(fact.get("complete")) is not bool
            or fact.get("standard_sha256") != row["standard_sha256"] or fact.get("capture_sha256") != row.get("capture_sha256")
            or not fact.get("result_sha256") or fact["result_sha256"] != execution.get("result_sha256")
            or fact["result_sha256"] != receipt.get("result_sha256")):
        return False
    result = row.get("result")
    return summary or (isinstance(result, dict) and digest(result) == fact["result_sha256"]
                       and result.get("complete") == fact["complete"] and result.get("outcome") == fact["outcome"])


def employee_view(executions, request, task, *, summary=False):
    """The stored monitoring facts and the device proof remain private until Core closes."""
    from .brand_execution import REJECTIONS
    if summary:
        row = {key: task[key] for key in (*IDENTITY, "brand", "employee_id", "state", "standard_sha256",
               "batch_id", "created_at", "updated_at", "dispatch_issued_at", "revision") if key in task}
    else:
        row = executions.ws.public(task)
        for key in ("result", "review_result", "result_receipt", "review_outcome", "execution_state"):
            row.pop(key, None)
    archive = task["file_archive"] if summary else row["file_archive"]
    row["file_archive"] = {"state": archive["state"], "inputs": archive["inputs"],
                           "output": {"state": archive["output"]["state"], "files": []}}
    if row["state"] in ("COMPLETED", "INCOMPLETE"):
        row["state"] = "UNKNOWN"
    if summary and (not task.get("execution_id") or not task.get("dispatch_issued_at")
                    or archive["state"] != "VERIFIED"):
        return row
    if not summary and not task.get("collection_issued_at"):
        return row
    attempt = task.get("_execution_submission")
    try:
        execution = executions.read(request, task)
    except (HTTPException, httpx.HTTPError):
        if task.get("dispatch_issued_at") or task.get("execution_id"):
            row["state"] = "UNKNOWN"
        return row
    if execution is None:
        if (task.get("execution_id") or task.get("review_started") or summary
                or attempt and attempt.get("attempted") is not False):
            row["state"] = "UNKNOWN"
        elif archive["inputs"]["state"] == "VERIFIED":
            code = attempt.get("rejection_code") if attempt else "NOT_SUBMITTED"
            if code in REJECTIONS or code == "NOT_SUBMITTED" and not task.get("dispatch_issued_at"):
                row.update(state="PREPARED", execution_rejection={"outcome": "NOT_APPLIED", "code": code})
        return row
    row["execution_id"] = execution["execution_id"]
    state = execution["dispatch_state"]
    if state != "EXECUTION_COMPLETED":
        row["state"] = row["execution_state"] = "UNKNOWN" if state == "OUTCOME_UNKNOWN" else state
        return row
    if not task.get("dispatch_issued_at") or not confirmed_result({**task, "file_archive": archive}, execution, summary=summary):
        row["state"] = "UNKNOWN"
        return row
    row.update(state="COMPLETED" if task["review_result"]["complete"] else "INCOMPLETE",
               execution_state=state, review_outcome=task["review_outcome"], file_archive=archive)
    if not summary:
        row.update(result=task["result"], review_result=task["review_result"], result_receipt=task["result_receipt"])
    return row


def lease_binding(lease):
    return digest({key: lease[key] for key in (
        "execution_id", "resource_id", "resource_generation", "lease_id", "fencing_token")})


def browser_scope(lease):
    if lease.get(CHROME) is not True:
        return {}
    return {CHROME: True, **{key: lease[key] for key in (*OWNER, *DEVICE)}}


def check_lease(ws, task, lease):
    """Core alone selects the browser. Never reinterpret a partial browser receipt as a native lease."""
    plan = task.get("_rituals_index")
    if not isinstance(lease, dict):
        raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH")
    if "_rituals_index" in task and (not isinstance(plan, dict) or plan.get("binding") != lease_binding(lease)):
        raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
    if (not any(key.startswith("chrome_") for key in lease)
            and "binding_id" not in lease and "binding_generation" not in lease and not (plan and "browser" in plan)):
        return
    try:
        submission = task["_execution_submission"]
        now = datetime.now(timezone.utc)
        expires = datetime.fromisoformat(lease["lease_expires_at"].replace("Z", "+00:00"))
        if (not ws.enrolled_review_profile or not isinstance(ws.state, CorePilotState)
                or ws.service is None or not ws.stop_proof_verifier.supports(task)
                or lease[CHROME] is not True or lease["execution_target"] != "EMPLOYEE_AGENT"
                or any(key.startswith("chrome_") and key != CHROME for key in lease)
                or task["tool"] != "rituals" or task["operation"] != "price"
                or submission["attempted"] is not True or submission["key"] != task["task_id"]
                or submission["due_at"] is not None or utc_datetime(task["dispatch_issued_at"]) > now
                or expires <= now or any(not ID.fullmatch(lease[k]) or lease[k] != task[k] for k in OWNER)
                or not re.fullmatch("[0-9a-f]{32}", lease["binding_id"])
                or not re.fullmatch("autostart-[0-9a-f]{32}", lease["resource_id"])
                or not ID.fullmatch(lease["lease_id"])
                or any(type(lease[k]) is not int or lease[k] < 1 for k in
                       ("binding_generation", "resource_generation", "execution_revision", "fencing_token"))
                or (plan is not None or task.get("review_started")) and
                canonical(plan["browser"]) != canonical({key: lease[key] for key in (*OWNER, *DEVICE)})):
            raise ValueError
    except (KeyError, TypeError, ValueError, AttributeError):
        raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH") from None


def leased(ws, request, tid):
    task, lease = ws.leased_with_receipt(request, tid)
    if task["tool"] != "rituals":
        raise HTTPException(404, "TASK_NOT_FOUND")
    require_ready(ws, task)
    return task, lease


def masked(captures, codes):
    """Remove only the values the field plan may authorize, preserving the entire index."""
    for cap in captures:
        if cap.channel == "mini_program":
            for query in cap.queries:
                for page in query.pages:
                    for row in page.rows:
                        if row.sku_code == query.code:
                            row.name = row.store_sale_price = None
        else:
            selected = set()
            for detail in cap.details:
                for sku in detail.rows:
                    if sku.sku_code.strip() in codes:
                        selected.add((str(sku.product_id), str(sku.sku_id)))
                        sku.detail_price = None
            for page in cap.before + cap.after:
                for product in page.rows:
                    for quote in product.quotes:
                        if (str(product.id), str(quote.sku_id)) in selected:
                            quote.list_price = None
                            product.name = None
    return [cap.model_dump(mode="json") for cap in captures]


def receipt(ws, task):
    if not task.get("result") or ws.state.snapshot(task)["state"] != "VERIFIED":
        raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
    fact = task["review_result"]
    return {key: task[key] for key in ("task_id", "standard_sha256", "capture_sha256")} | {
        "result_sha256": fact["result_sha256"], "complete": fact["complete"]}


def browser_result(ws, task):
    """Sign only an independently computed result and its verified archive on this exact plan."""
    from .collector_stop_receipts import collector_run_id
    require_ready(ws, task)
    archive = ws.state.snapshot(task)
    try:
        index = task["_rituals_index"]
        fact, result = task["review_result"], task["result"]
        original, = archive["inputs"]["files"]
        output, = archive["output"]["files"]
        files = ServiceFileArchive(ws.service)
        if (not task["review_started"] or not index["browser"] or not HEX256.fullmatch(index["sha256"])
                or not HEX256.fullmatch(task["capture_sha256"]) or archive["state"] != "VERIFIED"
                or archive["output"]["state"] != "VERIFIED" or fact["producer"] != "FUNCTIONS"
                or archive["output"]["local_ref"] != task["capture_sha256"]
                or archive["inputs"]["local_ref"] != task["task_id"]
                or fact["outcome"] not in ("PASS", "FAIL", "INCOMPLETE")
                or fact["outcome"] == "PASS" and not fact["complete"]
                or fact["result_sha256"] != digest(result) or fact["standard_sha256"] != task["standard_sha256"]
                or fact["capture_sha256"] != task["capture_sha256"] or fact["outcome"] != task["review_outcome"]
                or fact["outcome"] != result["outcome"] or type(fact["complete"]) is not bool
                or fact["complete"] is not result["complete"]
                or task["result_receipt"] != {"result_id": task["task_id"], "result_sha256": fact["result_sha256"]}
                or original["role"] != "frozen_plan_source" or output["role"] != "audit_package"
                or any(not ID.fullmatch(item["file_id"]) or not HEX256.fullmatch(item["sha256"])
                       or type(item["size"]) is not int or not 0 < item["size"] <= MAX_FILE_BYTES
                       or files.recover(task, item) != item["file_id"] for item in (original, output))):
            raise ValueError
    except (KeyError, TypeError, ValueError, FileArchiveError):
        raise HTTPException(409, "STOP_PROOF_OUTPUT_UNCONFIRMED") from None
    return {"local_run_id": collector_run_id(task["task_id"], fact["result_sha256"], output),
            "result_sha256": fact["result_sha256"], "complete": fact["complete"],
            "output_file_id": output["file_id"], "output_sha256": output["sha256"]}


def stop_context(ws, request, task, lease):
    result = browser_result(ws, task)
    current, active = leased(ws, request, task["task_id"])
    if digest(current) != digest(task) or browser_scope(active) != browser_scope(lease):
        raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
    index = task["_rituals_index"]
    return {**result, "browser": index["browser"], "index_sha256": index["sha256"],
            "confirmation_sha256": task["pdf_confirmation_sha256"], "capture_sha256": task["capture_sha256"]}


def pin_stop(ws, task, proof_hash):
    def pin(current):
        if (digest(current) != digest(task)
                or current["_rituals_index"].get("stop_sha256", proof_hash) != proof_hash):
            raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
        current["_rituals_index"]["stop_sha256"] = proof_hash
    ws.state.mutate(task["task_id"], pin)


def save_plan(ws, request, task, lease, selection, index):
    tid = task["task_id"]
    pin = {"binding": lease_binding(lease), "sha256": digest(index)}
    if lease.get(CHROME) is not True:
        ws.changes(tid, {"_rituals_index": pin, "execution_id": task["execution_id"]},
                   immutable=("_rituals_index", "execution_id"))
        return
    selection["plan_sha256"] = pin["sha256"]
    pin.update(browser={k: lease[k] for k in (*OWNER, *DEVICE)}, device_plan=selection)
    current, active = leased(ws, request, tid)
    if browser_scope(active) != browser_scope(lease) or current["standard_sha256"] != task["standard_sha256"]:
        raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")

    def record(row):
        previous = row.get("_rituals_index")
        if (row.get("review_started") or row.get("result_receipt") or row.get("capture_sha256")
                or row.get("result") or ws.state.snapshot(row)["output"]["state"] != "NOT_STAGED"):
            # A delayed capture can win while the device is re-reading the catalogues.
            raise HTTPException(409, "REVIEW_ALREADY_STARTED")
        if (row.get("execution_id") not in (None, task["execution_id"])
                or row["revision"] != current["revision"]):
            raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
        if previous and previous != pin:
            # Both channels must have been read again. A delayed original POST cannot roll back the plan.
            fields = previous["device_plan"]["fields"]
            if any(selection["fields"][k]["captured_at"] <= fields[k]["captured_at"] for k in fields):
                raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
        row.update(_rituals_index=pin, execution_id=task["execution_id"])
    ws.state.mutate(tid, record)


def audit_package(task, pin, facts, result):
    package = canonical({"task_id": task["task_id"], "standard_sha256": task["standard_sha256"],
                         "capture_sha256": pin, "captures": facts, "result": result})
    if len(package) > MAX_FILE_BYTES:
        raise HTTPException(413, "FILE_SIZE_LIMIT")
    return ArchiveFile("result", "audit_package", "price-review.json", "application/json", package)


def check_upload(request, task, output):
    """An absence is authoritative only for a named, still active browser plan."""
    requested = request.headers.get("X-P4-Rituals-Plan")
    if not requested:
        return
    index = task.get("_rituals_index", {})
    if not HEX256.fullmatch(requested) or requested != index.get("sha256"):
        raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
    if (index.get("device_plan", {}).get("plan_sha256") == requested
            and not any(key in task for key in ("review_started", "result_receipt", "review_result", "result", "capture_sha256"))
            and not index.get("stop_sha256") and "pending_captures" not in index
            and output["state"] == "NOT_STAGED" and not output["files"] and output["local_ref"] is None):
        raise HTTPException(409, "RITUALS_CAPTURE_NOT_RECEIVED")


def recover_archive(ws, task):
    """Core allows a replay of the original operation only after an explicit missing receipt."""
    output = ws.state.snapshot(task)["output"]
    if output["state"] != "PENDING" or output["error"] != "FILE_RESUBMISSION_REQUIRED":
        return
    captures = task["_rituals_index"].get("pending_captures")
    if not captures:
        return
    pin = task["capture_sha256"]
    if (task.get("review_started") is not True or digest(captures) != pin
            or output["local_ref"] != pin or len(output["files"]) != 1
            or output["files"][0].get("file_id") is not None
            or task.get("result_receipt") != {"result_id": task["task_id"], "result_sha256": digest(task["result"])}):
        raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
    item = audit_package(task, pin, captures, task["result"])

    def unchanged(current):
        if current["revision"] != task["revision"]:
            raise HTTPException(409, "TASK_RECEIPT_CONFLICT")

    # stage checks the original size and digest. ServiceFileArchive checks the same operation ID again.
    ws.state.stage(task, "output", pin, item, ServiceFileArchive(ws.service), reserve=unchanged)


def submit(ws, request, tid, raw, *, plan):
    from .brand_review import review_fact
    from .rituals_capture_plan import prepare_fields
    from .rituals_review import review_captures
    from .rituals_routes import Evidence, SourceIndex, parse
    from .rituals_sources import derive
    from .tools.rituals.src.rituals_audit.models import StandardRow

    task, lease = leased(ws, request, tid)
    browser = lease.get(CHROME) is True
    model = Evidence
    if browser:
        from .rituals_search import BrowserEvidence, BrowserIndex, validate_search
        model = BrowserIndex if plan else BrowserEvidence
    form = parse(model, raw)
    if (isinstance(form, SourceIndex) != plan or form.task_id != tid
            or form.standard_sha256 != task["standard_sha256"]):
        raise HTTPException(409, "RITUALS_TASK_BINDING_MISMATCH")
    params = task["parameters"]
    if browser:
        try:
            validate_search(form.captures, [row["code"] for row in params["rows"]], params["channel_shops"]["wechat_shop"])
        except ValueError as exc:
            raise HTTPException(422, "RITUALS_CAPTURE_INVALID") from exc
    if plan:
        if task.get("review_started"):
            raise HTTPException(409, "REVIEW_ALREADY_STARTED")
        selection = prepare_fields(task, form)
        index = [cap.model_dump(mode="json") for cap in form.captures]
        save_plan(ws, request, task, lease, selection, index)
        return selection

    facts = strict_json(raw)["captures"]
    pin = digest(facts)
    codes = {row["code"] for row in params["rows"]}
    index = masked(form.captures, codes)
    expected = {"binding": lease_binding(lease), "sha256": digest(index)}
    saved = task.get("_rituals_index", {})
    if browser:
        saved = {key: saved.get(key) for key in expected}
    if saved != expected:
        raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
    if task.get("review_started"):
        if task.get("capture_sha256") != pin:
            raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
        return receipt(ws, task)

    # The original evidence, including native JSON number types, is archived unchanged.
    parsed = parse(model, raw)
    started = perf_counter()
    try:
        catalogues = [derive(cap, codes, params["channel_shops"][cap.channel]) for cap in parsed.captures]
        now = time()
        if any(not -30 <= now - cap.captured_at <= 600 for cap in catalogues):
            raise HTTPException(422, "RITUALS_CAPTURE_EXPIRED")
        standard = [StandardRow.model_validate(row) for row in params["rows"]]
        review = review_captures(standard, catalogues, params["channel_shops"], now=now)
    except ValueError as exc:
        raise HTTPException(422, "RITUALS_CAPTURE_INVALID") from exc

    execution_ms = round((perf_counter() - started) * 1000)
    finished = stamp()
    complete = all(c["complete"] for row in review["rows"] for c in row["channels"].values())
    # A verified price discrepancy remains a FAIL even if another item is incomplete.
    outcome = review["status"]
    result = {**review, "outcome": outcome, "complete": complete}
    fact = review_fact({**task, "capture_sha256": pin}, result)
    output = audit_package(task, pin, facts, result)

    def reserve(current):
        if (current.get("_rituals_index") != task["_rituals_index"]
                or current.get("execution_id") != task["execution_id"] or current.get("review_started")):
            raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
        if browser:
            current["_rituals_index"]["pending_captures"] = facts
        current.update(review_started=True, state="ARCHIVE_PENDING", capture_sha256=pin,
                       collection={"state": "COMPLETE", "complete": True,
                                   "recordCount": sum(len(cap.items) for cap in catalogues), "fileCount": None},
                       result=result, review_outcome=outcome, review_result=fact,
                       result_receipt={"result_id": tid, "result_sha256": fact["result_sha256"]},
                       executionFinishedAt=finished, timing={"executionMs": execution_ms, "deliveryMs": None})

    # After reservation the device only reads back this result, never a second collector submission.
    current, active = leased(ws, request, tid)
    if (lease_binding(lease) != lease_binding(active) or browser_scope(lease) != browser_scope(active)
            or task["pdf_confirmation_sha256"] != current["pdf_confirmation_sha256"]):
        raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
    started = perf_counter()
    # Keep the pending archive operation and the calculated result on a single Core revision.
    archive = ws.state.stage(task, "output", pin, output, ServiceFileArchive(ws.service), reserve=reserve)
    if archive["state"] != "VERIFIED":
        raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
    task = ws.changes(tid, {"deliveryFinishedAt": stamp(), "timing": {
        "executionMs": execution_ms, "deliveryMs": round((perf_counter() - started) * 1000)}})
    return receipt(ws, task)


def install(app, ws, prefix, read_body):
    # Depend on the retained PDF/price components only for an exact enrollment.
    from .rituals_pdf import install_pdf_routes
    from .rituals_routes import authorized_task, issue
    from .tools.rituals.src.rituals_audit.pdf_standard import confirm_pdf_standard
    install_pdf_routes(app, ws, prefix)
    base = prefix + "/rituals/tasks/{tid}"

    @app.post(base + "/resume")
    def resume(request: Request, tid: str):
        task = authorized_task(ws, request, tid, original_required=False)
        if (task.get("dispatch_issued_at") or task.get("execution_id") or task.get("review_started")
                or task.get("collection_issued_at") or task.get("pdf_confirmation_sha256")):
            raise HTTPException(409, "RITUALS_ALREADY_ISSUED")
        expected_codes = [row["code"] for row in task["parameters"]["rows"]]
        # issue() reads the private PDF receipts and reuses the original upload ID.
        packet = issue(ws, request, task)
        current = authorized_task(ws, request, tid)
        require_ready(ws, current)
        if (packet.get("task_id") != tid or packet.get("standard_sha256") != task["standard_sha256"]
                or packet.get("codes") != expected_codes or current["standard_sha256"] != task["standard_sha256"]
                or packet.get("confirmation_sha256") != current["pdf_confirmation_sha256"]):
            raise HTTPException(409, "RITUALS_TASK_BINDING_MISMATCH")
        return packet

    @app.get(base + "/input")
    def task_input(request: Request, tid: str):
        task, lease = leased(ws, request, tid)
        if task.get("review_started"):
            raise HTTPException(409, "REVIEW_ALREADY_STARTED")
        scope = browser_scope(lease)
        if scope:
            if request.headers.getlist("X-P4-Rituals-Search") != [WECHAT_SEARCH]:
                raise HTTPException(409, "RITUALS_SEARCH_VERSION_REQUIRED")
            scope["wechat_search"] = WECHAT_SEARCH
            if "_rituals_index" in task:
                scope["device_plan"] = task["_rituals_index"]["device_plan"]
        return {key: task[key] for key in (*IDENTITY, "standard_sha256", "employee_id")} | scope | {
            "codes": [row["code"] for row in task["parameters"]["rows"]],
            "channel_shops": task["parameters"]["channel_shops"],
            "confirmation_sha256": task["pdf_confirmation_sha256"], "stop_proof_required": True}

    @app.post(base + "/device-plan")
    async def plan(request: Request, tid: str):
        return await run_in_threadpool(submit, ws, request, tid, await read_body(request), plan=True)

    @app.post(base + "/device-captures")
    async def captures(request: Request, tid: str):
        return await run_in_threadpool(submit, ws, request, tid, await read_body(request), plan=False)

    @app.get(base + "/collector-result")
    def collector_result(request: Request, tid: str):
        task, lease = leased(ws, request, tid)
        output = ws.state.snapshot(task)["output"]
        if lease.get(CHROME) is True:
            check_upload(request, task, output)
        if task.get("result") and output["state"] == "PENDING":
            ws.state.retry(task, ServiceFileArchive(ws.service))
            task, current = leased(ws, request, tid)
            if lease_binding(lease) != lease_binding(current) or browser_scope(lease) != browser_scope(current):
                raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
            if lease.get(CHROME) is True and ws.state.snapshot(task)["output"]["error"] == "FILE_RESUBMISSION_REQUIRED":
                recover_archive(ws, task)
                task, current = leased(ws, request, tid)
                if browser_scope(lease) != browser_scope(current):
                    raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
        receipt(ws, task)
        public = ws.public(task)
        result = {key: public[key] for key in (*IDENTITY, "standard_sha256", "capture_sha256",
                                               "state", "file_archive", "review_result", "result")}
        if lease.get(CHROME) is True:
            result.update(browser_scope(lease), **browser_result(ws, task))
        return result
