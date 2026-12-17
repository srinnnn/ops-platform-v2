"""P4 v2 pilot API. State is P4-owned; identity and leases come from trusted providers."""

from dataclasses import replace
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from typing import Literal
from uuid import NAMESPACE_URL, uuid4, uuid5
from zipfile import BadZipFile

import httpx
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, BaseModel, Field

from .adapters import normalize_http
from .biore_archive_worker import BioreArchiveWorker
from .biore_handoff import unpack_package
from .core_files import FileArchiveError, ServiceFileArchive, file_scope
from .file_archive import MAX_FILE_BYTES, TaskFileArchive
from .platform import Store, digest
from .web_authority import APP, BRAND
from .web_toolkits import BrandToolkit
from .web_inputs import PreviewInput, freeze_input, inspect_input
from .web_workspace import archive_snapshot, record_archive_file, review_response, workspace_summary

PREFIX = "/api/p4/v2"
PROGRESS = {"WAITING", "RUNNING", "WAITING_LOGIN", "COMPLETED", "UNKNOWN", "FAILED"}


class Creation(BaseModel, extra="forbid"):
    tool: str
    brand_id: str
    application_id: str
    shop_id: str
    operation: str
    standard: dict
    input_manifest_ref: str


class DraftInput(BaseModel, extra="forbid"):
    calculation_owner: Literal["functions"] | None = None
    filename: str
    size: int = Field(ge=1, le=MAX_FILE_BYTES, strict=True)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class ReviewScheduleInput(BaseModel, extra="forbid"):
    due_at: AwareDatetime


class Confirmation(BaseModel, extra="forbid"):
    input_manifest_ref: str = Field(pattern=r"^[a-f0-9]{64}$")


def check_filename(filename):
    if (
        not filename.lower().endswith(".xlsx")
        or filename.startswith("~$")
        or len(filename) > 255
        or any(ord(c) < 32 or ord(c) == 127 or c in "/\\" for c in filename)
    ):
        raise HTTPException(422, "XLSX_NAME_REQUIRED")


def inspect_workbook(blob, filename):
    try:
        return inspect_input(blob, filename)
    except (BadZipFile, ValueError, KeyError, IndexError, SyntaxError):
        raise HTTPException(422, "INVALID_WORKBOOK")


def archive_item(task_id, role, name, mime, size, digest_value, *, object_id=None):
    return {
        "object_id": object_id or digest_value,
        "role": role,
        "name": name,
        "mime": mime,
        "size": size,
        "sha256": digest_value,
        "operation_id": str(uuid5(NAMESPACE_URL, f"ops-p4:{task_id}:{role}")),
    }


async def body_bytes(request, limit):
    output = bytearray()
    async for part in request.stream():
        if len(output) + len(part) > limit:
            raise HTTPException(413, "FILE_SIZE_LIMIT")
        output.extend(part)
    return bytes(output)


def checked_result(result, task):
    if not isinstance(result, dict) or set(result) != {
        "task_id",
        "tool",
        "standard_sha256",
        "complete",
        "outcome",
        "details",
    }:
        raise HTTPException(422, "INVALID_RESULT")
    if any(result[key] != task[key] for key in ("task_id", "tool", "standard_sha256")):
        raise HTTPException(409, "RESULT_BINDING_MISMATCH")
    try:
        normalized = normalize_http("biore", result["details"])
        run = result["details"]["run"]
        if (
            run["finalization"]["stage"] != "complete"
            or not isinstance(run.get("observations", []), list)
            or any(
                not isinstance(run["report"].get(k, []), list)
                or any(not isinstance(item, dict) for item in run["report"][k])
                for k in ("results", "gift_rule_results")
                if k in run["report"]
            )
            or run.get("plan_sha256") != task["standard_sha256"]
            or not all(
                isinstance(run.get(k), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", run[k])
                for k in ("id", "plan_id")
            )
            or normalized["complete"] is not result["complete"]
            or normalized["outcome"] != result["outcome"]
        ):
            raise HTTPException(422, "INVALID_RESULT")
    except (AttributeError, TypeError, ValueError, KeyError):
        raise HTTPException(422, "INVALID_RESULT")
    return run


def report_findings(run):
    report = run["report"]
    evidence = {}
    for observation in run.get("observations", []):
        if not isinstance(observation, dict):
            continue
        entry, module = observation.get("entry_id"), observation.get("module")
        if isinstance(entry, str) and isinstance(module, str):
            evidence[(entry, module)] = {
                key: observation[key]
                for key in ("evidence_id", "captured_at", "shop_name", "provenance")
                if isinstance(observation.get(key), str)
            }
    findings = []
    for finding in report.get("results", []):
        entry, module = finding.get("entry_id"), finding.get("module")
        observation = (
            evidence.get((entry, module)) if isinstance(entry, str) and isinstance(module, str) else None
        )
        findings.append({**finding, **observation} if observation else finding)
    return findings + report.get("gift_rule_results", [])


def create_web_app(root, authority, service=None, toolkit_directory=None, *, workspace=None, collector_verifier=None):
    if collector_verifier is not None and workspace is None:
        raise ValueError("BIORE_COLLECTOR_WORKSPACE_REQUIRED")
    if workspace is not None and service is None:
        raise ValueError("CORE_FILE_SERVICE_REQUIRED")
    store = Store(root) if workspace is None else None
    toolkit = BrandToolkit(toolkit_directory) if store else None
    if store:
        store.db.executescript("""
            CREATE TABLE IF NOT EXISTS web_uploads(
              id TEXT PRIMARY KEY, owner TEXT NOT NULL, info TEXT NOT NULL, blob BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS web_manifests(
              id TEXT PRIMARY KEY, owner TEXT NOT NULL, upload_id TEXT NOT NULL, standard TEXT NOT NULL, plan TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS web_results(
              task_id TEXT PRIMARY KEY, result_id TEXT NOT NULL, body TEXT NOT NULL, receipt TEXT NOT NULL);
        """)
    ledger = TaskFileArchive(store) if store else None
    core_files = ServiceFileArchive(service) if service is not None else None
    worker = BioreArchiveWorker(store, service) if store and service else None
    app = FastAPI(lifespan=worker.lifespan if worker else None)
    if store:
        app.state.store = store

    def legacy(method, path, **options):
        if store is not None:
            return app.api_route(path, methods=[method], **options)
        return lambda handler: handler

    def mutate(tid, transition):
        return workspace.mutate(tid, transition, workspace_summary)

    @app.exception_handler(httpx.HTTPError)
    async def upstream(_, exc):
        status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else 503
        return JSONResponse(
            {"detail": "CORE_REQUEST_REJECTED"},
            status_code=status if status in (401, 403, 404, 409, 422) else 503,
        )

    @app.exception_handler(FileArchiveError)
    async def archive_error(_, exc):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    def get_task(tid):
        try:
            task = workspace.task(workspace.get(tid)) if workspace is not None else store.get(tid)
        except KeyError:
            raise HTTPException(404, "TASK_NOT_FOUND")
        if (
            task.get("tool") != "biore"
            or task.get("application_id") != APP
            or task.get("brand_id") != BRAND
            or not (task.get("input_manifest_ref") or task.get("workspace_storage") == "core")
        ):
            raise HTTPException(404, "TASK_NOT_FOUND")
        return task

    def employee_task(req, tid, action):
        employee = authority.employee(req, action)
        task = get_task(tid)
        if task["employee_id"] != employee:
            raise HTTPException(404, "TASK_NOT_FOUND")
        return task

    def leased(req, tid, *, collector=False):
        task = get_task(tid)
        if (task.get("calculation_owner") == "functions") != collector:
            raise HTTPException(409, "BIORE_EXECUTION_MODE_MISMATCH")
        if not task.get("execution_id"):
            execution = req.headers.get("X-P4-Execution-Id", "")
            if not task.get("dispatch_issued_at") or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", execution):
                raise HTTPException(409, "EXECUTION_NOT_ASSIGNED")
            # Core can commit before the scheduling caller receives its response.
            # Verify the scoped lease before attaching that execution locally.
            authority.lease(req, {**task, "execution_id": execution})
            def recover(current, _payload):
                if current.get("execution_id") not in (None, execution):
                    raise HTTPException(409, "DISPATCH_CONFLICT")
                if not current.get("execution_id"):
                    current.update(execution_id=execution, state="QUEUED")
            return update_dispatch_task(tid, recover)
        authority.lease(req, task)
        return task

    def row(sql, values, missing):
        with store.lock:
            result = store.db.execute(sql, values).fetchone()
        if result is None:
            raise HTTPException(404, missing)
        return result

    def upload(uid, employee):
        raw, blob = row(
            "SELECT info,blob FROM web_uploads WHERE id=? AND owner=?", (uid, employee), "UPLOAD_NOT_FOUND"
        )
        return json.loads(raw), blob

    def manifest(mid, employee):
        uid, standard, plan = row(
            "SELECT upload_id,standard,plan FROM web_manifests WHERE id=? AND owner=?",
            (mid, employee),
            "MANIFEST_NOT_FOUND",
        )
        return uid, json.loads(standard), json.loads(plan)

    def core_task(task):
        if task.get("workspace_storage") != "core":
            raise HTTPException(404, "TASK_NOT_FOUND")
        if core_files is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        return task

    def core_original(task):
        source = task["source"]
        if not source.get("file_id"):
            raise HTTPException(409, "ORIGINAL_UPLOAD_REQUIRED")
        item = original_item(task)
        return service.read_original(
            file_scope(task), item["operation_id"],
            expected_size=source["size"], expected_sha256=source["sha256"],
        )

    def original_item(task):
        source = task["source"]
        return archive_item(
            task["task_id"], "frozen_plan_source", source["name"],
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            source["size"], source["sha256"],
        )

    def preview_record(source_id, info, blob, form):
        try:
            plan, standard, warnings = freeze_input(blob, info, form)
        except (ValueError, KeyError, IndexError) as error:
            raise HTTPException(422, str(error)[:360]) from error
        return {"input_manifest_ref": digest([source_id, standard["sha256"]]), "standard": standard, "plan": plan}, warnings

    def preview_response(record, warnings):
        return {
            "input_manifest_ref": record["input_manifest_ref"],
            "standard": record["standard"],
            "entries": record["plan"]["entries"],
            "gift_rules": record["plan"]["gift_rule_standards"],
            "warnings": warnings,
        }

    def save_preview(source_id, owner, info, blob, form):
        record, warnings = preview_record(source_id, info, blob, form)
        with store.lock, store.db:
            store.db.execute(
                "INSERT OR IGNORE INTO web_manifests VALUES(?,?,?,?,?)",
                (record["input_manifest_ref"], owner, source_id,
                 json.dumps(record["standard"]), json.dumps(record["plan"])),
            )
        return preview_response(record, warnings)

    def update_task(db, task, **changes):
        task.update(revision=task["revision"] + 1, **changes)
        db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(task), task["task_id"]))

    def employee_response(request, task, row):
        if task.get("calculation_owner") == "functions":
            from .biore_collection import employee_view
            return employee_view(authority, request, task, row)
        return row

    def public(request, task, *, include_findings=True):
        findings = []
        if workspace is not None:
            payload = task["_workspace"]
            archive = archive_snapshot(payload)
            if include_findings and payload.get("device_result"):
                report = payload["device_result"]["report"]
                findings = report["results"] + report.get("gift_rule_results", [])
            result = payload.get("result") if include_findings else None
            if result:
                findings = report_findings(result["body"]["details"]["run"])
        else:
            archive = ledger.snapshot(task["task_id"])
            if include_findings:
                with store.lock:
                    result = store.db.execute(
                        "SELECT body FROM web_results WHERE task_id=?", (task["task_id"],)
                    ).fetchone()
                if result:
                    findings = report_findings(json.loads(result[0])["details"]["run"])
        return employee_response(request, task, review_response(task, archive, findings))

    def saved_result(task):
        if workspace is not None:
            result = task["_workspace"].get("result")
            if not result:
                raise HTTPException(404, "RESULT_NOT_FOUND")
            return result["body"]
        return json.loads(row(
            "SELECT body FROM web_results WHERE task_id=?", (task["task_id"],), "RESULT_NOT_FOUND",
        )[0])

    @app.get("/api/health")
    def health():
        return {"status": "ok", "service": "p4"}

    @legacy("GET", PREFIX + "/toolkits")
    def toolkits(request: Request, brand_id: str):
        authority.employee(request, "view")
        if brand_id != BRAND:
            raise HTTPException(403, "PILOT_SCOPE_REJECTED")
        return {"brand_id": BRAND, "items": toolkit.items()}

    @legacy("GET", PREFIX + "/toolkits/{component}/content")
    def toolkit_download(component: str, request: Request):
        authority.employee(request, "view")
        return toolkit.download(component)

    @app.get(PREFIX + "/device")
    def device(request: Request):
        return authority.device(request, authority.employee(request, "execute"))

    @legacy("POST", PREFIX + "/inputs", status_code=201)
    async def add_input(request: Request, filename: str):
        owner = await run_in_threadpool(authority.employee, request, "execute")
        check_filename(filename)
        blob = await body_bytes(request, MAX_FILE_BYTES)
        info = await run_in_threadpool(inspect_workbook, blob, filename)
        uid = uuid4().hex
        with store.lock, store.db:
            store.db.execute("INSERT INTO web_uploads VALUES(?,?,?,?)", (uid, owner, json.dumps(info), blob))
        return {**info, "upload_id": uid}

    @legacy("GET", PREFIX + "/inputs/{uid}")
    def get_input(uid: str, request: Request):
        info, _ = upload(uid, authority.employee(request, "execute"))
        return {**info, "upload_id": uid}

    @legacy("POST", PREFIX + "/inputs/{uid}/preview")
    def prepare(uid: str, request: Request, form: PreviewInput):
        owner = authority.employee(request, "execute")
        info, blob = upload(uid, owner)
        return save_preview(uid, owner, info, blob, form)

    @legacy("GET", PREFIX + "/standards")
    def standards(request: Request):
        owner = authority.employee(request, "view")
        with store.lock:
            records = store.db.execute(
                "SELECT DISTINCT standard FROM web_manifests WHERE owner=?", (owner,)
            ).fetchall()
        return {"items": [json.loads(item[0]) for item in records]}

    @legacy("POST", PREFIX + "/tasks", status_code=201)
    def create(form: Creation, request: Request, idempotency_key: str = Header(min_length=1, max_length=160)):
        owner = authority.employee(request, "execute")
        if (form.brand_id, form.application_id, form.tool, form.operation) != (BRAND, APP, "biore", "review"):
            raise HTTPException(403, "PILOT_SCOPE_REJECTED")
        _, standard, plan = manifest(form.input_manifest_ref, owner)
        if form.shop_id != plan["shop_name"] or any(
            form.standard.get(k) != standard[k] for k in ("standard_id", "version", "sha256")
        ):
            raise HTTPException(409, "FROZEN_STANDARD_MISMATCH")
        try:
            task = store.create(
                owner,
                idempotency_key,
                {**form.model_dump(), "standard": standard, "standard_sha256": standard["sha256"]},
            )
        except ValueError as error:
            raise HTTPException(409, "IDEMPOTENCY_CONFLICT") from error
        authority.intent(task)
        return public(request, task)

    @app.post(PREFIX + "/tasks/drafts", status_code=201)
    def draft(form: DraftInput, request: Request, idempotency_key: str = Header(min_length=1, max_length=160)):
        owner = authority.employee(request, "execute")
        if core_files is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        check_filename(form.filename)
        fields = {
            "tool": "biore", "operation": "review", "brand_id": BRAND, "application_id": APP,
            "workspace_storage": "core", "shop_id": "",
            "source": {"name": form.filename, "size": form.size, "sha256": form.sha256},
        }
        if form.calculation_owner == "functions":
            from .biore_collection import SCOPE
            if collector_verifier is None or not collector_verifier.supports(SCOPE):
                raise HTTPException(503, "BIORE_COLLECTOR_NOT_ENROLLED")
            fields.update(calculation_owner="functions", pilot=1, shop_id=SCOPE["shop_id"])
        elif collector_verifier is not None:
            raise HTTPException(409, "BIORE_SERVER_REVIEW_REQUIRED")
        if workspace is not None:
            task = workspace.create(owner, idempotency_key, fields, workspace_summary, state="AWAITING_UPLOAD")
        else:
            try:
                task = store.create(owner, idempotency_key, fields, state="AWAITING_UPLOAD")
            except ValueError as error:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT") from error
        authority.intent(task)
        return public(request, task)

    @app.put(PREFIX + "/tasks/{tid}/original")
    async def original(tid: str, request: Request):
        task = core_task(await run_in_threadpool(employee_task, request, tid, "execute"))
        if request.headers.get("content-type") != "application/octet-stream":
            raise HTTPException(415, "ORIGINAL_CONTENT_TYPE_REQUIRED")
        source = task["source"]
        blob = await body_bytes(request, source["size"])
        if len(blob) != source["size"] or sha256(blob).hexdigest() != source["sha256"]:
            raise HTTPException(409, "ORIGINAL_CONTENT_MISMATCH")
        task = await run_in_threadpool(employee_task, request, tid, "execute")
        if task["source"].get("file_id"):
            return await run_in_threadpool(public, request, task)
        info = await run_in_threadpool(inspect_workbook, blob, source["name"])
        item = original_item(task)
        file_id = await run_in_threadpool(core_files.archive, task, item, blob)
        if workspace is not None:
            def attach_original(current, payload):
                record_archive_file(payload, "inputs", tid, item, file_id)
                if not current["source"].get("file_id"):
                    current.update(source={**info, "file_id": file_id}, state="AWAITING_CONFIRMATION")
                elif current["source"]["file_id"] != file_id:
                    raise HTTPException(409, "ORIGINAL_RECEIPT_MISMATCH")

            return await run_in_threadpool(public, request, await run_in_threadpool(mutate, tid, attach_original))
        with store.lock, store.db as db:
            db.execute("BEGIN IMMEDIATE")
            task = get_task(tid)
            ledger.record_core_file(db, tid, "inputs", tid, item, file_id)
            if not task["source"].get("file_id"):
                update_task(db, task, source={**info, "file_id": file_id}, state="AWAITING_CONFIRMATION")
            elif task["source"]["file_id"] != file_id:
                raise HTTPException(409, "ORIGINAL_RECEIPT_MISMATCH")
        return public(request, task)

    @app.post(PREFIX + "/tasks/{tid}/preview")
    def preview(tid: str, form: PreviewInput, request: Request):
        task = core_task(employee_task(request, tid, "execute"))
        if task["state"] != "AWAITING_CONFIRMATION":
            raise HTTPException(409, "TASK_NOT_AWAITING_CONFIRMATION")
        if task.get("calculation_owner") == "functions" and form.shop_id != "碧柔官方旗舰店":
            raise HTTPException(422, "BIORE_SHOP_MISMATCH")
        original_blob = core_original(task)
        if workspace is not None:
            record, warnings = preview_record(f"task:{tid}", task["source"], original_blob, form)

            def save_current_preview(current, payload):
                if current["state"] != "AWAITING_CONFIRMATION":
                    raise HTTPException(409, "TASK_NOT_AWAITING_CONFIRMATION")
                payload["preview"] = record

            mutate(tid, save_current_preview)
            return preview_response(record, warnings)
        return save_preview(f"task:{tid}", task["employee_id"], task["source"], original_blob, form)

    @app.put(PREFIX + "/tasks/{tid}/confirmation")
    def confirm(tid: str, form: Confirmation, request: Request):
        task = core_task(employee_task(request, tid, "execute"))
        if workspace is not None:
            def freeze_preview(current, payload):
                if current.get("input_manifest_ref"):
                    if current["input_manifest_ref"] != form.input_manifest_ref:
                        raise HTTPException(409, "FROZEN_STANDARD_MISMATCH")
                    return
                if current["state"] != "AWAITING_CONFIRMATION":
                    raise HTTPException(409, "TASK_NOT_AWAITING_CONFIRMATION")
                record = payload.get("preview")
                if not record or record["input_manifest_ref"] != form.input_manifest_ref:
                    raise HTTPException(409, "FROZEN_STANDARD_MISMATCH")
                shop = record["plan"]["shop_name"]
                if current.get("calculation_owner") == "functions":
                    if shop != "碧柔官方旗舰店":
                        raise HTTPException(409, "BIORE_SHOP_MISMATCH")
                    shop = current["shop_id"]
                current.update(state="PREPARED", confirmed_at=dispatch_time(), shop_id=shop,
                               standard=record["standard"], standard_sha256=record["standard"]["sha256"],
                               input_manifest_ref=form.input_manifest_ref)

            return public(request, mutate(tid, freeze_preview))
        with store.lock, store.db as db:
            db.execute("BEGIN IMMEDIATE")
            task = get_task(tid)
            if task.get("input_manifest_ref"):
                if task["input_manifest_ref"] != form.input_manifest_ref:
                    raise HTTPException(409, "FROZEN_STANDARD_MISMATCH")
            else:
                if task["state"] != "AWAITING_CONFIRMATION":
                    raise HTTPException(409, "TASK_NOT_AWAITING_CONFIRMATION")
                source_id, standard, plan = manifest(form.input_manifest_ref, task["employee_id"])
                if source_id != f"task:{tid}":
                    raise HTTPException(409, "FROZEN_STANDARD_MISMATCH")
                update_task(db, task, state="PREPARED", confirmed_at=dispatch_time(), shop_id=plan["shop_name"],
                            standard=standard, standard_sha256=standard["sha256"],
                            input_manifest_ref=form.input_manifest_ref)
        return public(request, task)

    def project_schedules(request, items):
        scheduled = [row for row in items if row.get("state")=="SCHEDULED"]
        if scheduled:
            receipts = authority.schedules(request)
            states = {"SCHEDULED":"SCHEDULED", "DISPATCHED":"QUEUED", "BLOCKED":"BLOCKED", "CANCELLED":"CANCELLED"}
            for row in scheduled:
                receipt = receipts.get(row.get("execution_id"))
                if not receipt or receipt.get("task_id")!=row["task_id"] or receipt.get("status") not in states:
                    raise HTTPException(503,"SCHEDULE_RECEIPT_MISMATCH")
                row["state"]=row["execution_state"]=states[receipt["status"]]

    @app.get(PREFIX + "/tasks")
    def tasks(request: Request, idempotency_key: str | None = None, cursor: str = "0"):
        owner = authority.employee(request, "view")
        if not re.fullmatch(r"[0-9]{1,19}", cursor) or int(cursor) > 2**63 - 1:
            raise HTTPException(422, "INVALID_CURSOR")
        if workspace is not None:
            result=workspace.list(owner, idempotency_key, cursor)
            project_schedules(request,result["items"])
            result["items"] = [employee_response(request, row, row) for row in result["items"]]
            return result
        offset = int(cursor)
        with store.lock:
            rows = store.db.execute(
                """SELECT body,key FROM tasks WHERE owner=? AND (? IS NULL OR key=?)
                   AND (json_extract(body,'$.input_manifest_ref') IS NOT NULL
                        OR json_extract(body,'$.workspace_storage')='core')
                   AND json_extract(body,'$.brand_id')=? AND json_extract(body,'$.application_id')=?
                   ORDER BY rowid DESC LIMIT 51 OFFSET ?""",
                (owner, idempotency_key, idempotency_key, BRAND, APP, offset),
            ).fetchall()
        items = [
            {**public(request, json.loads(raw), include_findings=False), "idempotency_key": key}
            for raw, key in rows[:50]
        ]
        project_schedules(request,items)
        return {"items": items, "next_cursor": str(offset + 50) if len(rows) > 50 else None}

    @app.get(PREFIX + "/tasks/{tid}")
    def detail(tid: str, request: Request):
        row=public(request, employee_task(request, tid, "view"))
        project_schedules(request,[row])
        return row

    @app.post(PREFIX + "/tasks/{tid}/intent")
    def intent(tid: str, request: Request):
        task = employee_task(request, tid, "execute")
        authority.intent(task)
        return {"task_id": tid}

    def dispatch_time():
        return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")

    def checked_dispatch(request, task):
        execution = authority.dispatch(request, task)  # provider recovers by stable task id
        if not isinstance(execution, str) or not execution:
            raise HTTPException(503, "DISPATCH_UNCONFIRMED")
        return execution

    def update_dispatch_task(tid, transition):
        if workspace is not None:
            return mutate(tid, transition)
        with store.lock, store.db as db:
            db.execute("BEGIN IMMEDIATE")
            task = get_task(tid)
            before = task.copy()
            transition(task, None)
            if task != before:
                task["revision"] += 1
                db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(task), tid))
            return task

    def reserve_dispatch(current, _payload):
        if not current.get("input_manifest_ref"):
            raise HTTPException(409, "TASK_CONFIRMATION_REQUIRED")
        if not current.get("execution_id") and not current.get("dispatch_issued_at"):
            current["dispatch_issued_at"] = dispatch_time()

    @app.post(PREFIX + "/tasks/{tid}/schedule")
    def schedule(tid: str, request: Request, form: ReviewScheduleInput):
        employee_task(request, tid, "execute")
        task = update_dispatch_task(tid, reserve_dispatch)
        if task.get("execution_id") and not task.get("schedule_id"):
            # The device can recover the execution while the create response is in flight.
            prior = authority.schedules(request).get(task["execution_id"])
            if not prior or prior.get("task_id") != tid:
                raise HTTPException(409, "TASK_ALREADY_DISPATCHED")
        receipt = authority.schedule(request, task, form.due_at.astimezone(timezone.utc))

        def remember(current, _payload):
            if current.get("execution_id") not in (None, receipt["execution_id"]):
                raise HTTPException(409, "DISPATCH_CONFLICT")
            if current.get("schedule_id") not in (None, receipt["schedule_id"]):
                raise HTTPException(409, "DISPATCH_CONFLICT")
            if not current.get("execution_id") or current["state"] == "SCHEDULED":
                current["state"] = {"DISPATCHED":"QUEUED"}.get(receipt["status"], receipt["status"])
            current.update(execution_id=receipt["execution_id"], schedule_id=receipt["schedule_id"],
                           delivery_origin_at=receipt.get("due_at"))

        update_dispatch_task(tid, remember)
        return receipt

    @app.post(PREFIX + "/tasks/{tid}/dispatch")
    def dispatch(tid: str, request: Request):
        employee_task(request, tid, "execute")
        def reserve_immediate(current, payload):
            first = not current.get("dispatch_issued_at") and not current.get("execution_id")
            reserve_dispatch(current, payload)
            if first:
                current["delivery_origin_at"] = current.get("confirmed_at")

        task = update_dispatch_task(tid, reserve_immediate)
        if task.get("schedule_id"):
            raise HTTPException(409,"TASK_ALREADY_SCHEDULED")
        if not task.get("execution_id"):
            execution = checked_dispatch(request, task)
            def assign(current, _payload):
                if not current.get("execution_id"):
                    current.update(state="QUEUED", execution_id=execution, delivery_origin_at=current.get("confirmed_at"))
                elif current["execution_id"] != execution:
                    raise HTTPException(409,"DISPATCH_CONFLICT")
            task = update_dispatch_task(tid, assign)
        return public(request, task)

    @app.get(PREFIX + "/tasks/{tid}/input")
    def input_info(tid: str, request: Request):
        task = leased(request, tid)
        if workspace is not None:
            record = task["_workspace"].get("preview")
            if not record or record["input_manifest_ref"] != task["input_manifest_ref"]:
                raise HTTPException(409, "FROZEN_STANDARD_MISMATCH")
            plan, info = record["plan"], task["source"]
        else:
            uid, _, plan = manifest(task["input_manifest_ref"], task["employee_id"])
            if task.get("workspace_storage") == "core":
                info = task["source"]
            else:
                info, _ = upload(uid, task["employee_id"])
        return {
            "task_id": tid,
            "execution_id": task["execution_id"],
            "standard_sha256": task["standard_sha256"],
            "plan": plan,
            "files": [{k: info[k] for k in ("name", "size", "sha256")}],
        } | ({"workspace_storage": "core"} if task.get("workspace_storage") == "core" else {})

    @app.get(PREFIX + "/tasks/{tid}/input/files/{sha}")
    def file(tid: str, sha: str, request: Request):
        task = leased(request, tid)
        in_core = task.get("workspace_storage") == "core"
        if in_core:
            info = task["source"]
        else:
            uid, _, _ = manifest(task["input_manifest_ref"], task["employee_id"])
            info, blob = upload(uid, task["employee_id"])
        if sha != info["sha256"]:
            raise HTTPException(404, "FILE_NOT_FOUND")
        if in_core:
            blob = core_original(core_task(task))
        return Response(
            content=blob, media_type="application/octet-stream", headers={"Cache-Control": "no-store"}
        )

    @app.post(PREFIX + "/tasks/{tid}/progress")
    def progress(tid: str, request: Request, form: dict):
        task = leased(request, tid, collector=collector_verifier is not None)
        if (
            (collector_verifier is not None and form.get("status") not in ("RUNNING","WAITING_LOGIN","FAILED"))
            or form.get("channel") not in ("oms", "merchant")
            or not isinstance(form.get("status"), str)
            or form["status"] not in PROGRESS
            or form.get("execution_id") != task["execution_id"]
        ):
            raise HTTPException(422, "INVALID_PROGRESS")
        if workspace is not None:
            def save_progress(current, _payload):
                if current["state"] in ("SCHEDULED", "QUEUED", "RUNNING"):
                    current.update(
                        state="RUNNING", progress={**current.get("progress", {}), form["channel"]: form["status"]},
                    )

            mutate(tid, save_progress)
            return {"task_id": tid}
        with store.lock, store.db as db:
            db.execute("BEGIN IMMEDIATE")
            task = get_task(tid)
            if task["state"] in ("SCHEDULED", "QUEUED", "RUNNING"):
                progress = {**task.get("progress", {}), form["channel"]: form["status"]}
                task.update(progress=progress, state="RUNNING", revision=task["revision"] + 1)
                db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(task), tid))
        return {"task_id": tid}

    @app.post(PREFIX + "/tasks/{tid}/results")
    async def results(tid: str, request: Request):
        await run_in_threadpool(leased, request, tid)
        try:
            form = json.loads(await body_bytes(request, MAX_FILE_BYTES))
        except ValueError as error:
            raise HTTPException(422, "INVALID_RESULT") from error
        task = await run_in_threadpool(leased, request, tid)
        if (
            not isinstance(form, dict)
            or form.get("execution_id") != task["execution_id"]
            or not isinstance(form.get("result_id"), str)
            or not re.fullmatch(r"[\w.-]{1,128}", form["result_id"], re.ASCII)
        ):
            raise HTTPException(422, "INVALID_RESULT")
        result = form.get("result")
        run = checked_result(result, task)
        receipt = {
            "result_id": form["result_id"],
            "task_id": tid,
            "execution_id": task["execution_id"],
            "result_sha256": digest(result),
        }
        fields = {
            "state": "COMPLETED" if result["complete"] else "UNKNOWN",
            "review_outcome": result["outcome"],
            "result_sha256": receipt["result_sha256"],
            "run_id": run["id"],
            "plan_id": run["plan_id"],
        }
        if workspace is not None:
            def save_result(current, payload):
                if payload.get("result"):
                    if payload["result"]["receipt"] != receipt:
                        raise HTTPException(409, "RESULT_CONFLICT")
                    return
                payload["result"] = {"body": result, "receipt": receipt}
                current.update(fields)

            await run_in_threadpool(mutate, tid, save_result)
            return receipt
        with store.lock, store.db as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("SELECT receipt FROM web_results WHERE task_id=?", (tid,)).fetchone()
            if previous:
                if json.loads(previous[0]) != receipt:
                    raise HTTPException(409, "RESULT_CONFLICT")
                return receipt
            task = get_task(tid)
            task.update(revision=task["revision"] + 1, **fields)
            db.execute(
                "INSERT INTO web_results VALUES(?,?,?,?)",
                (tid, form["result_id"], json.dumps(result), json.dumps(receipt)),
            )
            db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(task), tid))
        return receipt

    @app.get(PREFIX + "/tasks/{tid}/result-receipts/{rid}")
    def receipt(tid: str, rid: str, request: Request):
        task = leased(request, tid)
        if workspace is not None:
            result = task["_workspace"].get("result")
            if result and result["receipt"]["result_id"] == rid:
                return result["receipt"]
            raise HTTPException(404, "RESULT_NOT_FOUND")
        return json.loads(
            row(
                "SELECT receipt FROM web_results WHERE task_id=? AND result_id=?",
                (tid, rid),
                "RESULT_NOT_FOUND",
            )[0]
        )

    def archive_core_result(task, output, run_id, digest_value):
        tid = task["task_id"]
        item = archive_item(
            tid, "audit_package", output.name, output.mime, len(output.content), digest_value,
            object_id=output.object_id,
        )
        if len(output.content) > MAX_FILE_BYTES:
            raise HTTPException(413, "FILE_SIZE_LIMIT")
        # ServiceFileArchive checks the immutable operation receipt first. Only
        # ARCHIVE_RECEIPT_NOT_FOUND permits replay of the same ID and verified bytes.
        file_id = core_files.archive(task, item, output.content)
        if not file_id:
            raise HTTPException(503, "BIORE_ARCHIVE_PENDING")
        if file_id == task["source"]["file_id"]:
            raise HTTPException(409, "ARCHIVE_DISTINCT_FILES_REQUIRED")
        if workspace is not None:
            def attach_result(current, payload):
                first_output = "output" not in payload.get("archive", {})
                record_archive_file(payload, "output", run_id, item, file_id)
                if first_output:
                    current["delivered_at"] = dispatch_time()
                if current.get("calculation_owner") == "functions":
                    if current["capture_sha256"] != task["capture_sha256"] or archive_snapshot(payload)["state"] != "VERIFIED":
                        raise HTTPException(409, "BIORE_ARCHIVE_MISMATCH")
                    current.update(state="INCOMPLETE", review_outcome="UNKNOWN")

            return archive_snapshot(mutate(tid, attach_result)["_workspace"])
        with store.lock, store.db as db:
            db.execute("BEGIN IMMEDIATE")
            ledger.record_core_file(db, tid, "output", run_id, item, file_id)
        return ledger.snapshot(tid)

    @app.put(PREFIX + "/tasks/{tid}/archive")
    async def archive(tid: str, request: Request):
        await run_in_threadpool(leased, request, tid)
        blob = await body_bytes(request, MAX_FILE_BYTES)
        task = await run_in_threadpool(leased, request, tid)
        digest_value = sha256(blob).hexdigest()
        if digest_value != request.headers.get("x-p4-archive-sha256"):
            raise HTTPException(422, "ARCHIVE_DIGEST_MISMATCH")
        result = saved_result(task)
        run = result["details"]["run"]
        try:
            inputs, output = await run_in_threadpool(unpack_package, task, run, blob, verify_report=True)
        except (BadZipFile, ValueError, KeyError, TypeError, RuntimeError) as error:
            raise HTTPException(422, "ARCHIVE_PACKAGE_INVALID") from error
        in_core = task.get("workspace_storage") == "core"
        if in_core:
            info = core_task(task)["source"]
        else:
            uid, _, _ = manifest(task["input_manifest_ref"], task["employee_id"])
            info, _ = upload(uid, task["employee_id"])
        if len(inputs) != 1 or inputs[0].object_id != info["sha256"]:
            raise HTTPException(422, "ARCHIVE_SOURCE_MISMATCH")
        if in_core:
            return await run_in_threadpool(archive_core_result, task, output, run["id"], digest_value)
        inputs = [replace(inputs[0], name=info["name"])]
        return await run_in_threadpool(
            ledger.stage_biore_handoff, task, run["plan_id"], run["id"], inputs, output
        )

    if collector_verifier is not None:
        from .biore_collection import install
        install(app, authority, service, collector_verifier, leased, mutate, archive_core_result, body_bytes)
    return app
