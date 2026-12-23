"""Employee-session API for explicitly enrolled P4 pilot workspaces."""

from __future__ import annotations

from contextlib import asynccontextmanager
import hashlib
import hmac
from base64 import urlsafe_b64encode
import re
from datetime import datetime, timezone
from urllib.parse import quote, unquote
from typing import Literal

import httpx
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from . import chrome_bape
from .adapters import normalize_http
from .anf_preparation import BrowserDispatch, authorize_setup, bind_setup, expired_setup, finish_setup, register_anf_preparation
from .collection_schema import Collection, EXECUTION_CONTRACT
from .core_files import FileArchiveError, ServiceFileArchive, file_scope
from .file_archive import ArchiveFile, MAX_FILE_BYTES, AF_HCO_SOURCE_EXPANDED_BYTES, original_file_limit
from .pilot_state import CorePilotState, LocalPilotState, public_task
from .pilot_schedule import projected_schedule, register_pilot_schedules
from .platform import TaskInput, digest
from .review_result_schema import ReviewResult
from .stop_proof import MAX_PROOF_BYTES, StopProofVerifier, strict_json, utc_datetime

PREFIX = "/api/p4/v1"
APPS = {"anf": "p4-anf-hco-review", "bape": "p4-bape-price-verification", "rapido": "p4-rapido-review", "columbia": "p4-columbia-review", "rituals": "rituals-price-audit"}
OPERATIONS = {"anf": "activity_review", "bape": "price_review"}
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SHA = re.compile(r"[a-f0-9]{64}")
ID = re.compile(r"[A-Za-z0-9_-]{1,160}")
AF_HCO_PROFILE_SCOPES = {
    "ANF": ("e4df136a99874a164cf5910e8f8921c9", "ANF0S01"),
    "HCO": ("ac21743329a6a4f80f7be4438c19c5ef", "HCO0S01"),
}

def validate_af_hco_profile_scopes(pilots):
    if not isinstance(pilots, list) or not 1 <= len(pilots) <= 2:
        raise ValueError("INVALID_AF_HCO_REVIEW_PROFILE")
    brands = set()
    for row in pilots:
        if (not isinstance(row, dict) or not af_hco_review_scope({**row, "operation": row.get("operation", "activity_review")})
                or (row.get("brand_id"), row.get("shop_id")) != AF_HCO_PROFILE_SCOPES.get(row.get("brand"))
                or row["brand"] in brands):
            raise ValueError("INVALID_AF_HCO_REVIEW_PROFILE")
        brands.add(row["brand"])
    return pilots


def af_hco_review_scope(task):
    return (task.get("tool") == "anf" and task.get("operation") == "activity_review"
            and task.get("application_id") == "p4-anf-hco-review"
            and task.get("brand") in ("ANF", "HCO")
            and task.get("shop_id") == {"ANF": "ANF0S01", "HCO": "HCO0S01"}.get(task.get("brand")))


def af_hco_review_task(task):
    # A header or GET can never upgrade the authoritative stored task.
    return task.get("execution_contract") == EXECUTION_CONTRACT and af_hco_review_scope(task)



class Creation(TaskInput):
    parameters: dict


class Progress(BaseModel, extra="forbid", strict=True):
    revision: int = Field(ge=1)
    status: Literal["RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UNKNOWN"]
    collection: Collection | None = None
    bape_export_started: bool | None = None
    bape_intent: dict | None = None
    bape_inventory_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    bape_snapshot_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class Result(BaseModel, extra="forbid"):
    result_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")
    details: dict


class Column(BaseModel, extra="forbid", strict=True):
    column_index: int = Field(ge=0)
    values: list[str] = Field(min_length=1, max_length=20000)


class Sheet(BaseModel, extra="forbid", strict=True):
    sheet_name: str = Field(min_length=1)
    price_flags: list[str] = Field(default_factory=lambda: ["RL"])
    columns: list[Column] = Field(default_factory=list, max_length=30)


class AnfPlan(BaseModel, extra="forbid", strict=True):
    activity_id: str = Field(pattern=r"^P[0-9]+$", max_length=80)
    sheets: list[str] = Field(min_length=1, max_length=255)
    baseline_sheet: str | None = None
    filters: list[Sheet] = Field(default_factory=list)
    product_source: Literal["DATA_QUERY", "PAGE"] = "DATA_QUERY"
    workbook_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def safe_name(name, suffix):
    if (
        not isinstance(name, str)
        or len(name) > 180
        or not name.lower().endswith(suffix)
        or any(c in name for c in "/\\")
        or any(ord(c) < 32 for c in name)
    ):
        raise HTTPException(422, "INVALID_ARTIFACT_NAME")
    return name


class Workspace:
    def __init__(self, root, authority, pilots, service, workspace_clients, stop_proof_verifier, *, af_hco_review_only=False, enrolled_review_profile=False):
        self.authority, self.service = authority, service
        self.stop_proof_verifier = stop_proof_verifier or StopProofVerifier({})
        self.af_hco_review_only = af_hco_review_only
        self.enrolled_review_profile = enrolled_review_profile
        self.executions = None
        if af_hco_review_only:
            validate_af_hco_profile_scopes(pilots)
            if not all(self.stop_proof_verifier.supports(row) for row in pilots):
                raise ValueError("P4_PORTABLE_PROOF_NOT_READY")
        self.scopes = {}
        for row in pilots:
            tool, brand = row["tool"], row["brand"]
            key = row["brand_id"], row["application_id"], row["shop_id"]
            if (
                key in self.scopes
                or not all(isinstance(v, str) and v.strip() for v in key)
                or key[1] != APPS.get(tool)
                or brand not in {"anf": ("ANF", "HCO"), "bape": ("BAPE",), "rapido": ("RAPIDO",), "columbia": ("Columbia",), "rituals": ("Rituals",)}.get(tool, ())
            ):
                raise ValueError("INVALID_P4_PILOT_SCOPE")
            if tool == "rituals":
                from .rituals_enrollment import validate_scope
                validate_scope(row)
                if (not enrolled_review_profile or workspace_clients is None
                        or not self.stop_proof_verifier.supports(row)):
                    raise ValueError("RITUALS_ENROLLED_WORKSPACE_REQUIRED")
            self.scopes[key] = dict(row)
        self.tools = frozenset(row["tool"] for row in self.scopes.values())
        self.coupon = None
        if "rapido" in self.tools:
            from . import chrome_coupon
            self.coupon = chrome_coupon
        if workspace_clients is None:
            self.state = LocalPilotState(root, enrolled_review_profile=enrolled_review_profile)
        else:
            scopes = {key[:2] for key in self.scopes}
            if root is not None or service is None or not scopes or set(workspace_clients) != scopes:
                raise ValueError("INVALID_P4_WORKSPACE_CONFIGURATION")
            self.state = CorePilotState(workspace_clients, enrolled_review_profile=enrolled_review_profile)

    def employee(self, request, brand, app, shop, tool, action):
        scope = self.scopes.get((brand, app, shop))
        if not scope or scope["tool"] != tool:
            raise HTTPException(404, "PILOT_SCOPE_NOT_FOUND")
        return self.authority.employee(request, brand, app, action)

    def require_tool(self, tid, tool=None):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", tid):
            raise HTTPException(404, "TASK_NOT_FOUND")
        task = self.state.get(tid)
        scope = self.scopes.get((task["brand_id"], task["application_id"], task["shop_id"]))
        if (
            not scope
            or task.get("pilot") != 1
            or scope["brand"] != task["brand"]
            or scope["tool"] != task["tool"]
            or tool
            and task["tool"] != tool
        ):
            raise HTTPException(404, "TASK_NOT_FOUND")
        self.require_profile_task(task)
        return task

    def strict_af_hco_scope(self, application):
        return self.af_hco_review_only or self.enrolled_review_profile and application == APPS['anf']

    def require_profile_task(self, task):
        if task.get("tool") == "rituals":
            from .rituals_enrollment import validate_task
            validate_task(self, task)
        if self.strict_af_hco_scope(task.get('application_id')) and not af_hco_review_task(task):
            raise HTTPException(404, "TASK_NOT_FOUND")
        return task

    def owned(self, request, tid, action):
        task = self.require_tool(tid)
        who = self.employee(
            request, task["brand_id"], task["application_id"], task["shop_id"], task["tool"], action
        )
        if who != task["employee_id"]:
            raise HTTPException(404, "TASK_NOT_FOUND")
        return task

    def changes(self, tid, fields, *, immutable=()):
        def transition(task):
            if task.get("no_export_proof") and "bape_capture_binding" in fields:
                raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
            for key in immutable:
                if task.get(key) is not None and task[key] != fields[key]:
                    raise HTTPException(409, "TASK_RECEIPT_CONFLICT")
            task.update(fields)

        return self.state.mutate(tid, transition)

    def create(self, request, body, key, *, export_confirmed=False):
        try:
            form = Creation.model_validate(body)
            employee = self.employee(
                request, form.brand_id, form.application_id, form.shop_id, form.tool, "execute"
            )
            scope = self.scopes[(form.brand_id, form.application_id, form.shop_id)]
            if form.tool not in OPERATIONS or form.operation != OPERATIONS[form.tool] or not key or len(key) > 160:
                raise HTTPException(422, "INVALID_PILOT_REQUEST")
            if form.tool == "anf":
                params = AnfPlan.model_validate(form.parameters).model_dump(exclude_none=True)
            else:
                from .bape_pilot import validate_parameters

                params = validate_parameters(form.parameters)
        except (ValidationError, ValueError) as exc:
            raise HTTPException(422, "INVALID_PILOT_PARAMETERS") from exc
        body = {**form.model_dump(), "brand": scope["brand"], "parameters": params, "pilot": 1}
        if chrome_bape.browser_creation(self, body):
            if not export_confirmed:
                raise HTTPException(422, "BAPE_EXPORT_CONFIRMATION_REQUIRED")
            body["export_confirmed"] = True
        if form.tool == 'anf':
            body['execution_contract'] = EXECUTION_CONTRACT
        task = self.state.create(employee, digest([form.brand_id, form.application_id, form.shop_id, key]), body)
        if export_confirmed and (task.get('execution_id') or task.get('result_receipt')):
            return self.detail(request, task['task_id'])
        return self.public(task)

    def public(self, task):
        self.require_profile_task(task)
        return public_task(task, self.state.snapshot(task))

    def detail(self, request, tid):
        task = self.owned(request, tid, "view")
        if self.executions is not None and self.executions.handles(task):
            return self.executions.project(request, task)
        if expired_setup(self, request, task):
            return {**self.public(task), "browser_handoff": "expired", "state": "UNKNOWN"}
        return self.public(projected_schedule(self, request, task))

    def stage(self, task, phase, ref, item):
        if self.service is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        return self.state.stage(task, phase, ref, item, ServiceFileArchive(self.service))

    def original(self, request, tid, content, name):
        task = self.owned(request, tid, "execute")
        if task.get("export_confirmed") is True:
            self.owned(request, tid, "file.upload")
        if task["tool"] == "rituals":
            raise HTTPException(409, "RITUALS_STANDARD_ALREADY_FROZEN")
        if task.get("preparation_state") is not None:
            raise HTTPException(409, "PREPARATION_ORIGINAL_IMMUTABLE")
        if (
            not content
            or len(content) > original_file_limit(task)
            or hashlib.sha256(content).hexdigest() != task["standard_sha256"]
        ):
            raise HTTPException(422, "ORIGINAL_HASH_MISMATCH")
        from .bape_routes import inspect_source_bytes

        limit = original_file_limit(task)
        book = inspect_source_bytes(content, max_bytes=limit,
                                    max_expanded_bytes=AF_HCO_SOURCE_EXPANDED_BYTES if limit > MAX_FILE_BYTES else 80 * 1024**2)
        try:
            params = task["parameters"]
            if task["tool"] == "anf":
                sheets = params["sheets"]
                baseline = params.get("baseline_sheet")
                selected = sheets + ([baseline] if baseline else [])
                if (
                    len(set(selected)) != len(selected)
                    or not set(selected).issubset(book.sheetnames)
                    or any(f["sheet_name"] not in selected for f in params["filters"])
                ):
                    raise HTTPException(422, "ANF_SHEET_SELECTION_MISMATCH")
            else:
                from .bape_routes import validate_workbook_mapping
                validate_workbook_mapping(book, params["mapping"])
        finally:
            book.close()
        self.authority.bind(request, task)
        snapshot = self.stage(
            task,
            "inputs",
            tid,
            ArchiveFile("original", "frozen_plan_source", safe_name(name, ".xlsx"), XLSX, content),
        )
        if snapshot["inputs"]["state"] != "VERIFIED":
            raise HTTPException(503, "ORIGINAL_RECEIPT_PENDING")
        if task.get("export_confirmed") is True:
            return self.detail(request, tid)
        return self.public(self.require_tool(tid))

    def dispatch(self, request, tid, setup=None):
        task = self.owned(request, tid, "execute")
        authorize_setup(self, request, task, setup)
        if task.get("execution_id"):
            bind_setup(task, setup)
        if task.get("preparation_state") not in (None, "FROZEN"):
            raise HTTPException(409, "PREPARATION_NOT_FROZEN")
        if task["tool"] == "rituals":
            from .rituals_enrollment import require_ready
            require_ready(self, task)
        if self.executions is not None and self.executions.handles(task):
            return self.executions.submit(request, task)
        if task.get('scheduled_for') is not None:
            raise HTTPException(409,'TASK_ALREADY_SCHEDULED')
        self.authority.bind(request, task)
        if self.state.snapshot(task)["inputs"]["state"] != "VERIFIED":
            raise HTTPException(409, "ORIGINAL_RECEIPT_REQUIRED")
        if not task.get("execution_id"):
            def reserve_immediate(current):
                bind_setup(current, setup)
                if current.get("preparation_state") not in (None, "FROZEN"):
                    raise HTTPException(409, "PREPARATION_NOT_FROZEN")
                if current.get('scheduled_for') is not None:
                    raise HTTPException(409,'TASK_ALREADY_SCHEDULED')
                if not current.get('execution_id') and not current.get('dispatch_issued_at'):
                    current['dispatch_issued_at']=stamp()
            task=self.state.mutate(tid,reserve_immediate)
            if task.get('execution_id'):
                return self.public(task)
            devices = self.authority.devices(task["brand_id"], task["application_id"])
            eid = devices.dispatch(request, task) if setup is None else devices.dispatch(request, task, setup)
            if not isinstance(eid, str) or not ID.fullmatch(eid):
                raise HTTPException(503, "DISPATCH_RECEIPT_MISMATCH")
            def record(current):
                if not current.get("execution_id"):
                    current.update(state="QUEUED", execution_id=eid)
                    finish_setup(self, current, setup)
                elif current["execution_id"] != eid:
                    raise HTTPException(409, "DISPATCH_CONFLICT")

            task = self.state.mutate(tid, record)
        return self.public(task)

    def leased_with_receipt(self, request, tid):
        task = self.require_tool(tid)
        if not task.get("execution_id"):
            candidate=request.headers.get('X-P4-Execution-Id','')
            recovering_collector = (self.executions is not None and self.executions.handles(task)
                                    and not self.executions.offline(task) and task.get('_execution_submission') is not None)
            if not ID.fullmatch(candidate) or not (recovering_collector or (task.get('tool') == 'anf'
                    and task.get('execution_contract') == EXECUTION_CONTRACT and task.get('scheduled_for') is not None)):
                raise HTTPException(409, "TASK_NOT_DISPATCHED")
            # The following Core lease check must prove this candidate before it
            # can reach a read response; GET never persists this recovered ID.
            task={**task,'execution_id':candidate}
        lease = self.authority.devices(task["brand_id"], task["application_id"]).lease(request, task)
        chrome_bape.checked_binding(self, task, lease)
        if self.coupon is not None:
            self.coupon.checked_binding(self, task, lease)
        elif ("_chrome_coupon_binding" in task or "_chrome_coupon_stop" in task
              or isinstance(lease, dict) and "chrome_rapido_coupon" in lease):
            raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH")
        if task["tool"] == "rituals" and "_rituals_index" in task:
            from .rituals_enrollment import lease_binding
            plan = task["_rituals_index"]
            if not isinstance(plan, dict) or plan.get("binding") != lease_binding(lease):
                raise HTTPException(409, "RITUALS_CAPTURE_PLAN_MISMATCH")
        return task, lease

    def leased(self, request, tid):
        task, lease = self.leased_with_receipt(request, tid)
        if isinstance(lease, dict) and self.coupon is not None and lease.get(self.coupon.FLAG) is True:
            return {**task, self.coupon.BINDING: {k: lease[k] for k in self.coupon.FIELDS}}
        if isinstance(lease, dict) and lease.get(chrome_bape.FLAG) is True:
            return {**task, chrome_bape.BINDING: {k: lease[k] for k in chrome_bape.SCOPE_FIELDS}}
        return task

    def allows_task_key(self, task):
        return (self.strict_af_hco_scope(task["application_id"]) and af_hco_review_task(task)
                and (task["brand_id"], task["shop_id"]) == AF_HCO_PROFILE_SCOPES[task["brand"]])

    @staticmethod
    def stop_scope(task, lease):
        return {
            "task_id": task["task_id"], "execution_id": task["execution_id"], "brand_id": task["brand_id"],
            "application_id": task["application_id"], "store_id": task["shop_id"],
            "input_sha256": task["standard_sha256"],
            **{key: lease[key] for key in ("resource_id", "resource_generation", "lease_id", "fencing_token")},
        }

    def stop_credential(self, request, tid):
        task, lease = self.leased_with_receipt(request, tid)
        if task["task_id"] == tid and self.coupon is not None and lease.get(self.coupon.FLAG) is True:
            if self.coupon.STOP in task or request.headers.get("X-P4-No-Export") is not None:
                raise HTTPException(409, "STOP_CREDENTIAL_NOT_READY")
            context = self.coupon.stop_context(self, task)
            self.coupon.recheck(self, request, task)
            return self.stop_proof_verifier.task_credential(self.stop_scope(task, lease), task_context=context)
        if task["task_id"] == tid and lease.get(chrome_bape.FLAG) is True:
            if chrome_bape.STOP in task:
                raise HTTPException(409, "STOP_CREDENTIAL_NOT_READY")
            context = chrome_bape.rejection_context(self, request, task, lease)
            if context is None:
                no_export = request.headers.get("X-P4-No-Export") == "true"
                not_sent = chrome_bape.not_sent_intent(request, lease, no_export=no_export)
                task[chrome_bape.BINDING] = {k: lease[k] for k in chrome_bape.SCOPE_FIELDS}
                context = chrome_bape.stop_context(self, task, no_export=no_export, not_sent=not_sent)
            chrome_bape.recheck(self, request, task)
            return self.stop_proof_verifier.task_credential(self.stop_scope(task, lease), task_context=context)
        if task["task_id"] != tid or not self.allows_task_key(task):
            raise HTTPException(404, "TASK_NOT_FOUND")
        if self.service is None or not self.stop_proof_verifier.supports(task):
            raise HTTPException(503, "STOP_PROOF_TRUST_UNAVAILABLE")
        if (task.get("state") not in ("QUEUED", "SCHEDULED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED")
                or task.get("result_receipt") is not None or task.get("result") is not None
                or task.get("preparation_state") not in (None, "FROZEN")
                or not isinstance(task.get("standard_sha256"), str) or not SHA.fullmatch(task["standard_sha256"])
                or self.state.snapshot(task)["inputs"]["state"] != "VERIFIED"):
            raise HTTPException(409, "STOP_CREDENTIAL_NOT_READY")
        try:
            utc_datetime(task.get("dispatch_issued_at"))
        except ValueError:
            raise HTTPException(409, "STOP_CREDENTIAL_NOT_READY") from None
        if (any(type(lease.get(k)) is not int or lease[k] < 1 for k in ("resource_generation", "fencing_token"))
                or any(not isinstance(lease.get(k), str) or not ID.fullmatch(lease[k])
                       for k in ("resource_id", "lease_id"))):
            raise HTTPException(403, "DEVICE_LEASE_SCOPE_MISMATCH")
        return self.stop_proof_verifier.task_credential(self.stop_scope(task, lease))

    def certify_no_export(self, task, lease, proof, *, request, not_sent):
        tid = task["task_id"]
        expected = {**self.stop_scope(task, lease), "local_run_id": tid}
        context = None
        earliest = task["dispatch_issued_at"]
        if lease.get(chrome_bape.FLAG) is True:
            task[chrome_bape.BINDING] = {k: lease[k] for k in chrome_bape.SCOPE_FIELDS}
            context = chrome_bape.stop_context(self, task, no_export=True, not_sent=not_sent)
            if not_sent is not None:
                earliest = (utc_datetime(context["submitted_after"]) + chrome_bape.EXPORT_WINDOW).isoformat()
        try:
            proof_hash = self.stop_proof_verifier.verify(
                proof, expected, dispatched_at=earliest, no_export=True,
                allow_task_key=context is not None, task_context=context)
        except ValueError as exc:
            raise HTTPException(422, "STOP_PROOF_NOT_VERIFIED") from exc
        if context is not None:
            chrome_bape.recheck(self, request, task)

        def record(current):
            attempt = current.get("_execution_submission")
            if context is not None:
                if (current["revision"] != task["revision"] or current.get("bape_export_started") and not_sent is None
                        or current.get(chrome_bape.STOP, proof_hash) != proof_hash):
                    raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
                if not_sent is not None:
                    if digest(current) != digest(task):
                        raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
                    current.update(bape_not_sent_intent_sha256=not_sent, bape_not_sent_proof=proof_hash)
                current[chrome_bape.BINDING] = task[chrome_bape.BINDING]
                current[chrome_bape.STOP] = proof_hash
            if (current.get("tool") != "bape" or current.get("task_id") != tid
                    or current.get("execution_id") not in (None, task["execution_id"])
                    or current.get("execution_id") is None and (
                        not isinstance(attempt, dict) or attempt.get("attempted") is not True or attempt.get("key") != tid)
                    or any(current.get(k) != task.get(k) for k in (
                        "brand_id", "application_id", "employee_id", "shop_id", "standard_sha256",
                        "_execution_submission", "dispatch_issued_at"))
                    or current.get("result_receipt") or current.get("result") or current.get("capture_sha256")
                    or current.get("bape_capture_binding") or current.get("no_export_proof", proof_hash) != proof_hash):
                raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
            current.update(execution_id=task["execution_id"], no_export_proof=proof_hash,
                           state="FAILED", failure_reason="BAPE_NO_EXPORT")

        self.state.mutate(tid, record)
        return self.record_bape_failure(task, expected, "BAPE_NO_EXPORT", proof_hash)

    def record_bape_failure(self, task, expected, failure, proof_hash):
        certified = {key: expected[key] for key in ("brand_id", "application_id", "execution_id", "resource_id",
                                                   "resource_generation", "lease_id", "fencing_token")}
        ack = self.service.certify_review_stop(file_scope(task), {
            **certified, "failure": failure, "proof_sha256": proof_hash})
        expected_ack = {"task_id": task["task_id"], "execution_id": task["execution_id"], "proof_sha256": proof_hash}
        if ack != expected_ack:
            raise HTTPException(503, "STOP_PROOF_RECEIPT_MISMATCH")
        return {**expected_ack, "state": "RECORDED"}

    def certify_stop(self, request, tid, proof):
        task, lease = self.leased_with_receipt(request, tid)
        if self.service is None or not self.stop_proof_verifier.supports(task):
            raise HTTPException(503, "STOP_PROOF_TRUST_UNAVAILABLE")
        if task["tool"] == "bape" and task["task_id"] == tid:
            rejection = chrome_bape.rejection_context(self, request, task, lease)
            if rejection is not None:
                expected = {**self.stop_scope(task, lease), "local_run_id": tid}
                try:
                    earliest = task["dispatch_issued_at"]
                    if "export_receipt" in rejection:
                        earliest = max(earliest, rejection["export_receipt"]["downloaded_at"], key=utc_datetime)
                    proof_hash = self.stop_proof_verifier.verify(
                        proof, expected, dispatched_at=earliest,
                        allow_task_key=True, task_context=rejection)
                except ValueError as exc:
                    raise HTTPException(422, "STOP_PROOF_NOT_VERIFIED") from exc
                chrome_bape.pin_rejection(self, request, task, rejection, proof_hash)
                return self.record_bape_failure(task, expected, chrome_bape.EXPORT_REJECTED, proof_hash)
            no_export = (isinstance(proof, dict) and isinstance(proof.get("payload"), dict)
                         and proof["payload"].get("version") == "P4_BAPE_NO_EXPORT_V1")
            not_sent = chrome_bape.not_sent_intent(request, lease, no_export=no_export)
            if no_export:
                return self.certify_no_export(task, lease, proof, request=request, not_sent=not_sent)
        context = None
        if self.coupon is not None and lease.get(self.coupon.FLAG) is True:
            context = self.coupon.stop_context(self, task)
        if lease.get(chrome_bape.FLAG) is True:
            if chrome_bape.BINDING not in task:
                raise HTTPException(409, "STOP_PROOF_OUTPUT_UNCONFIRMED")
            context = chrome_bape.stop_context(self, task)
        snapshot = self.state.snapshot(task)
        files = snapshot["output"]["files"]
        receipt, result = task.get("result_receipt"), task.get("result")
        brand_collector = task['tool'] in ('rapido', 'columbia', 'rituals')
        if brand_collector:
            from .collector_stop_receipts import collector_run_id
            public = self.public(task)
            result, fact = public.get('result'), public.get('review_result', {})
            if (not result or fact.get('producer') != 'FUNCTIONS' or fact.get('result_sha256') != digest(result)
                    or fact.get('standard_sha256') != task['standard_sha256']
                    or fact.get('capture_sha256') != task.get('capture_sha256')
                    or fact.get('outcome') != result.get('outcome') or fact.get('complete') != result.get('complete')):
                raise HTTPException(409, 'STOP_PROOF_OUTPUT_UNCONFIRMED')
            receipt = {'result_id': tid, 'result_sha256': fact['result_sha256']}
        if (snapshot['state'] != 'VERIFIED' or snapshot['output']['state'] != 'VERIFIED'
                or not receipt or not result or len(files) != 1
                or not isinstance(files[0].get('file_id'), str) or not ID.fullmatch(files[0]['file_id'])
                or not isinstance(files[0].get('sha256'), str) or not SHA.fullmatch(files[0]['sha256'])
                or type(files[0].get('size')) is not int or files[0]['size'] <= 0
                or not brand_collector and (files[0].get('sha256') != result['output_sha256']
                                           or files[0].get('size') != result['output_size'])):
            raise HTTPException(409, "STOP_PROOF_OUTPUT_UNCONFIRMED")
        local_run_id = (collector_run_id(tid, receipt['result_sha256'], files[0])
                        if brand_collector else receipt['result_id'])
        if task["task_id"] != tid:
            raise HTTPException(404, "TASK_NOT_FOUND")
        expected = {**self.stop_scope(task, lease), "local_run_id": local_run_id}
        try:
            proof_hash = self.stop_proof_verifier.verify(
                proof, expected, dispatched_at=task["dispatch_issued_at"],
                allow_task_key=context is not None or self.allows_task_key(task), task_context=context
            )
        except ValueError as exc:
            raise HTTPException(422, "STOP_PROOF_NOT_VERIFIED") from exc
        if self.coupon is not None and lease.get(self.coupon.FLAG) is True:
            self.coupon.recheck(self, request, task)
            def pin_coupon(current):
                if digest(current) != digest(task) or current.get(self.coupon.STOP, proof_hash) != proof_hash:
                    raise HTTPException(409, "COUPON_TASK_CHANGED")
                current[self.coupon.STOP] = proof_hash
                current["result_receipt"] = receipt
            self.state.mutate(tid, pin_coupon)
        if lease.get(chrome_bape.FLAG) is True:
            chrome_bape.recheck(self, request, task)
            def pin(current):
                if digest(current) != digest(task) or current.get(chrome_bape.STOP, proof_hash) != proof_hash:
                    raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
                current[chrome_bape.STOP] = proof_hash
            self.state.mutate(tid, pin)
        ack = self.service.certify_review_stop(file_scope(task), {
            key: expected[key] for key in ("brand_id", "application_id", "execution_id", "resource_id",
                                          "resource_generation", "lease_id", "fencing_token")
        } | {"result_id": receipt["result_id"], "result_sha256": receipt["result_sha256"],
             "output_file_id": files[0]["file_id"], "output_sha256": files[0]["sha256"],
             "proof_sha256": proof_hash})
        expected_ack = {"task_id": tid, "execution_id": task["execution_id"], "proof_sha256": proof_hash}
        if ack != expected_ack:
            raise HTTPException(503, "STOP_PROOF_RECEIPT_MISMATCH")
        return {**expected_ack, "state": "RECORDED"}


async def read_body(req, limit=MAX_FILE_BYTES):
    content = bytearray()
    async for chunk in req.stream():
        if len(content) + len(chunk) > limit:
            raise HTTPException(413, "FILE_SIZE_LIMIT")
        content.extend(chunk)
    if not content:
        raise HTTPException(422, "EMPTY_ARTIFACT")
    return bytes(content)


def create_pilot_app(root, authority, pilots, *, service=None, workspace_clients=None, stop_proof_verifier=None, af_hco_review_only=False, enrolled_review_profile=False):
    workspace = Workspace(root, authority, pilots, service, workspace_clients, stop_proof_verifier,
                          af_hco_review_only=af_hco_review_only, enrolled_review_profile=enrolled_review_profile)

    tools = workspace.tools
    chrome_coupon = workspace.coupon
    applications = {key[:2] for key in workspace.scopes}

    @asynccontextmanager
    async def lifespan(_):
        runner = None
        # The background loop claims only offline work. Interactive tasks still
        # need ReviewExecutions for their own dispatch and receipts.
        if workspace.executions is not None and "columbia" in tools:
            import asyncio
            runner = asyncio.create_task(workspace.executions.run())
        try:
            yield
        finally:
            if runner is not None:
                workspace.executions.stopping.set()
                await runner
            workspace.state.close()

    app = FastAPI(
        title="P4 pilot tasks", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan
    )
    app.state.pilot = workspace
    register_anf_preparation(app, workspace, Sheet)
    register_pilot_schedules(app,workspace,stamp)

    @app.exception_handler(httpx.HTTPError)
    async def upstream(_, exc):
        status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else 503
        return JSONResponse(
            {"detail": "CORE_REQUEST_REJECTED"},
            status_code=status if status in (401, 403, 404, 409, 413, 422) else 503,
        )

    @app.exception_handler(FileArchiveError)
    async def archive_error(_, exc):
        known = {
            "FILE_SIZE_LIMIT": 413,
            "STAGED_FILE_CHANGED": 409,
            "ARCHIVE_ALREADY_STAGED_OR_WRONG_SCOPE": 409,
        }
        return JSONResponse({"detail": "ARCHIVE_REQUEST_REJECTED"}, status_code=known.get(str(exc), 503))

    @app.get(PREFIX + "/pilot-shops")
    def shops(request: Request, brand_id: str, application_id: str):
        if enrolled_review_profile and (brand_id, application_id) not in applications:
            raise HTTPException(404, "PILOT_SCOPE_NOT_FOUND")
        authority.employee(request, brand_id, application_id, "view")
        return {
            "items": [
                {"shop_id": shop, "label": row.get("label", shop)}
                for (brand, app_id, shop), row in workspace.scopes.items()
                if (brand, app_id) == (brand_id, application_id)
            ]
        }

    @app.get(PREFIX + "/device")
    def device(request: Request, brand_id: str, application_id: str, task_type: str | None = None):
        if (brand_id, application_id) not in applications:
            raise HTTPException(404, "PILOT_SCOPE_NOT_FOUND")
        if workspace.strict_af_hco_scope(application_id) and task_type not in (None, "review"):
            raise HTTPException(404, "PILOT_SCOPE_NOT_FOUND")
        employee = authority.employee(request, brand_id, application_id, "execute")
        return authority.devices(brand_id, application_id).device(request, employee)

    @app.get(PREFIX + "/tasks")
    def listing(request: Request, brand_id: str, application_id: str, cursor: int = 0):
        if cursor < 0 or cursor > 2**63 - 1:
            raise HTTPException(422, "INVALID_CURSOR")
        if enrolled_review_profile and (brand_id, application_id) not in applications:
            raise HTTPException(404, "PILOT_SCOPE_NOT_FOUND")
        owner = authority.employee(request, brand_id, application_id, "view")
        shops = [shop for b, a, shop in workspace.scopes if (b, a) == (brand_id, application_id)]
        result=workspace.state.listing(owner, brand_id, application_id, shops, cursor)
        if application_id == APPS["rapido"] and chrome_coupon is not None and workspace.executions is not None:
            result["items"] = [workspace.executions.project(request, row, summary=True)
                               if row.get(chrome_coupon.FLAG) is True else projected_schedule(workspace, request, row)
                               for row in result["items"]]
            return result
        if application_id == APPS["bape"]:
            result["items"] = [workspace.executions.project(request, row, summary=True)
                               if row.get("export_confirmed") is True else projected_schedule(workspace, request, row)
                               for row in result["items"]]
            return result
        if application_id == APPS["rituals"]:
            from .rituals_enrollment import employee_view
            result["items"] = [employee_view(workspace.executions, request, row, summary=True)
                               for row in result["items"] if row.get("summary_version") == "p4-review-v2"
                               and row.get("tool") == "rituals" and row.get("operation") == "price"
                               and re.fullmatch("[a-f0-9]{32}", row["task_id"])]
            return result
        if workspace.strict_af_hco_scope(application_id):
            verified = []
            for item in result['items']:
                try:
                    trusted = workspace.owned(request, item['task_id'], 'view')
                    verified.append(workspace.public(trusted))
                except HTTPException as exc:
                    if exc.status_code != 404:
                        raise
            result['items'] = verified
        result['items']=[projected_schedule(workspace,request,task) for task in result['items']]
        return result

    @app.post(PREFIX + "/tasks", status_code=201)
    def create(
        request: Request, body: Creation, idempotency_key: str = Header(min_length=1, max_length=160)
    ):
        return workspace.create(request, body.model_dump(), idempotency_key)

    @app.get(PREFIX + "/tasks/{tid}")
    def detail(request: Request, tid: str, check_browser_setup: bool = False):
        task = workspace.detail(request, tid)
        if (check_browser_setup and af_hco_review_task(task) and task.get("execution_device") == "browser"
                and task.get("preparation_state") == "FROZEN" and task.get("state") == "PREPARED"
                and not any(task.get(k) for k in ("dispatch_issued_at", "execution_id", "browser_handoff", "scheduled_for"))
                and task["file_archive"]["inputs"]["state"] == "VERIFIED"):
            from .pilot_schedule import no_execution
            current = workspace.owned(request, tid, "execute")
            if (current["revision"] == task["revision"] and no_execution(workspace, request, current)
                    and workspace.require_tool(tid)["revision"] == current["revision"]):
                task["browser_handoff"] = "unsubmitted"
        return task

    @app.put(PREFIX + "/tasks/{tid}/original")
    async def original(request: Request, tid: str, x_p4_filename: str = Header()):
        task = await run_in_threadpool(workspace.owned, request, tid, "execute")
        return await run_in_threadpool(
            workspace.original, request, tid, await read_body(request, original_file_limit(task)), unquote(x_p4_filename)
        )

    @app.post(PREFIX + "/tasks/{tid}/dispatch")
    def dispatch(request: Request, tid: str, form: BrowserDispatch | None = None):
        return workspace.dispatch(request, tid, form.browser_setup if form else None)

    @app.get(PREFIX + "/tasks/{tid}/input")
    def task_input(request: Request, tid: str):
        task = workspace.leased(request, tid)
        if chrome_bape.BINDING in task:
            return JSONResponse(chrome_bape.task_input(workspace, task), headers={"Cache-Control": "no-store"})
        if task["tool"] == "rituals":
            raise HTTPException(409, "RITUALS_DEVICE_INPUT_REQUIRED")
        result = workspace.public(task)
        if workspace.stop_proof_verifier.supports(task):
            result["stop_proof_required"] = True
        return result

    if af_hco_review_only or enrolled_review_profile:
        @app.post(PREFIX + "/tasks/{tid}/stop-credential")
        async def stop_credential(request: Request, tid: str):
            # Bind the private tool exchange to Core's original redemption proof.
            # The short-lived worker bearer alone must never authorize signing.
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 43:
                    raise HTTPException(403, "REVIEW_TOOL_PROOF_REQUIRED")
                raw.extend(chunk)
            digest = hashlib.sha256(b"ops-core/p4-review/session\x00" + raw).digest()
            expected = b"Bearer p4s." + urlsafe_b64encode(digest).rstrip(b"=")
            if not re.fullmatch(rb"[A-Za-z0-9_-]{43}", raw) or not hmac.compare_digest(
                    expected, request.headers.get("authorization", "").encode()):
                raise HTTPException(403, "REVIEW_TOOL_PROOF_REQUIRED")
            issued = await run_in_threadpool(workspace.stop_credential, request, tid)
            return JSONResponse(issued, headers={"Cache-Control": "no-store"})

    @app.post(PREFIX + "/tasks/{tid}/stop-proof")
    async def stop_proof(request: Request, tid: str):
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > MAX_PROOF_BYTES:
                raise HTTPException(413, "STOP_PROOF_TOO_LARGE")
            raw.extend(chunk)
        try:
            proof = strict_json(raw)
        except (ValueError, RecursionError) as exc:
            raise HTTPException(422, "INVALID_STOP_PROOF") from exc
        return await run_in_threadpool(workspace.certify_stop, request, tid, proof)

    @app.post(PREFIX + "/tasks/{tid}/progress")
    def progress(request: Request, tid: str, form: Progress):
        verified=workspace.leased(request, tid)
        wire = form.model_dump(exclude_unset=True)
        if form.collection is None:
            wire.pop("collection", None)
        if any(wire.get(k) is None and k in wire for k in (
                "bape_export_started", "bape_intent", "bape_inventory_sha256", "bape_snapshot_sha256")):
            raise HTTPException(422, "BAPE_EXPORT_INTENT_INVALID")
        export_intent = chrome_bape.progress(workspace, verified, wire)

        def advance(task):
            if task.get('execution_id') not in (None,verified['execution_id']):
                raise HTTPException(409,'DISPATCH_CONFLICT')
            task['execution_id']=verified['execution_id']
            revision = task.get("progress_revision", 0)
            collection = form.collection.model_dump() if form.collection is not None else None
            fingerprint = digest({**wire, "collection": collection} if collection is not None else wire)
            if collection is not None and (task['tool'] != 'anf' or task.get('execution_contract') != EXECUTION_CONTRACT):
                raise HTTPException(409, 'COLLECTION_CONTRACT_REQUIRED')
            if chrome_bape.BINDING in verified and (chrome_bape.STOP in task or task.get("result_receipt")
                                                    or task.get(chrome_bape.PROCESSING, {}).get("rejected")):
                raise HTTPException(409, "BAPE_CAPTURE_CONFLICT")
            same = task.get('progress_fingerprint') == fingerprint
            legacy_replay = 'progress_fingerprint' not in task and collection is None and not wire.get("bape_export_started")
            if form.revision == revision and task.get("progress_status") == form.status and (same or legacy_replay):
                return
            if task.get("no_export_proof") or task.get("result_receipt") or form.revision != revision + 1:
                raise HTTPException(409, "PROGRESS_REVISION_CONFLICT")
            chrome_bape.bind_progress(task, verified, wire, export_intent)
            task.update(
                state=form.status,
                progress_status=form.status,
                progress_revision=form.revision,
                progress_fingerprint=fingerprint,
            )
            if collection is not None:
                task['collection'] = collection

        workspace.state.mutate(tid, advance)
        if form.collection is not None:
            wire["collection"] = form.collection.model_dump()
        return wire

    @app.get(PREFIX + "/tasks/{tid}/input/prepared")
    def prepared_input(request: Request, tid: str):
        from .tools.anf.anf.prepared_input import validate_prepared_input
        task = workspace.leased(request, tid)
        if not af_hco_review_task(task) or request.headers.get("X-P4-Anf-Protocol") != "AF_HCO_REVIEW_V1":
            raise HTTPException(409, "AF_HCO_REVIEW_WORKER_REQUIRED")
        if task.get('preparation_state') != 'FROZEN' or not task.get('_prepared_input'):
            raise HTTPException(409, 'PREPARED_INPUT_UNAVAILABLE')
        original = workspace.state.snapshot(task)['inputs']
        if original['state'] != 'VERIFIED' or len(original['files']) != 1:
            raise HTTPException(409, 'ORIGINAL_RECEIPT_REQUIRED')
        package = task['_prepared_input']
        try:
            validate_prepared_input(package, task)
        except (ValueError, TypeError, KeyError) as error:
            raise HTTPException(409, 'PREPARED_INPUT_MISMATCH') from error
        if package['sha256'] != task.get('prepared_input_sha256'):
            raise HTTPException(409, 'PREPARED_INPUT_MISMATCH')
        return package

    @app.get(PREFIX + "/tasks/{tid}/input/content")
    def source(request: Request, tid: str):
        task = workspace.leased(request, tid)
        if chrome_bape.BINDING in task:
            raise HTTPException(403, "BAPE_SERVER_COMPUTATION_REQUIRED")
        if task["tool"] == "rituals":
            raise HTTPException(409, "RITUALS_DEVICE_INPUT_REQUIRED")
        if workspace.service is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        original = workspace.state.snapshot(task)["inputs"]
        if original["state"] != "VERIFIED" or len(original["files"]) != 1:
            raise HTTPException(409, "ORIGINAL_RECEIPT_REQUIRED")
        item = original["files"][0]
        data = service.read_original(
            file_scope(task),
            item["operation_id"],
            expected_size=item["size"],
            expected_sha256=task["standard_sha256"],
        )
        return Response(data, media_type=XLSX, headers={"Cache-Control": "no-store"})

    @app.post(PREFIX + "/tasks/{tid}/results")
    def results(request: Request, tid: str, form: Result):
        task = workspace.leased(request, tid)
        if task["tool"] in ("bape", "rapido", "columbia", "rituals"):
            raise HTTPException(403, task["tool"].upper() + "_SERVER_COMPUTATION_REQUIRED")
        details = form.details
        if (
            not SHA.fullmatch(str(details.get("output_sha256", "")))
            or type(details.get("output_size")) is not int
            or not 0 < details["output_size"] <= MAX_FILE_BYTES
        ):
            raise HTTPException(422, "INVALID_OUTPUT_BINDING")
        try:
            if task["tool"] == "anf":
                raw = details["review"]
                plan = task["parameters"]
                local = raw["request"]
                if (
                    raw["review_id"] != form.result_id
                    or raw["brand"] != task["brand"]
                    or raw["file_sha256"] != task["standard_sha256"]
                    or local["activity_id"] != plan["activity_id"]
                    or local["sheets"] != plan["sheets"]
                    or any(
                        local.get(k, v) != plan.get(k, v)
                        for k, v in (
                            ("baseline_sheet", None),
                            ("filters", []),
                            ("product_source", "DATA_QUERY"),
                        )
                    )
                    or plan.get("workbook_id")
                    and local["workbook_id"] != plan["workbook_id"]
                ):
                    raise ValueError("STANDARD_MISMATCH")
                review = normalize_http("anf", raw)
                normalized = {
                    "outcome": review["outcome"],
                    "complete": review["complete"],
                    "output_sha256": details["output_sha256"],
                    "output_size": details["output_size"],
                }
                if 'review_result' in details:
                    result = ReviewResult.model_validate(details['review_result']).model_dump()
                    sheets = result['products']['sheets']
                    names = [row['sheet_name'] for row in sheets]
                    baseline = plan.get('baseline_sheet')
                    if (result['review_id'] != form.result_id or result['complete'] and (
                            not review['complete'] or result['outcome'] != review['outcome'])
                            or result['products']['status'] != raw['product_check']['status']
                            or result['labels']['status'] != raw['conflict_check']['status']
                            or len(set(names)) != len(names)
                            or any(name not in plan['sheets'] for name in names)
                            or any((row['stage'] is None) != (baseline is None)
                                   or row['stage'] is not None and row['stage']['baseline_sheet'] != baseline for row in sheets)
                            or result['products']['complete'] and not result['products']['truncated'] and set(names) != set(plan['sheets'])
                            or result['products']['complete'] and result['products']['sheets_total'] != len(plan['sheets'])):
                        raise ValueError('RESULT_BINDING_MISMATCH')
                    normalized.update(complete=result['complete'], outcome=result['outcome'])
            else:
                raise HTTPException(403, "SERVER_COMPUTATION_REQUIRED")
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise HTTPException(422, "INVALID_REVIEW_RESULT") from exc
        receipt = {
            "result_id": form.result_id,
            "result_sha256": digest(details),
            "task_id": tid,
            "execution_id": task["execution_id"],
        }
        workspace.changes(
            tid,
            {
                "state": "ARCHIVE_PENDING",
                "result": normalized,
                "review_outcome": normalized["outcome"],
                "result_receipt": receipt,
                **({'review_result': result} if task['tool'] == 'anf' and 'review_result' in details else {}),
            },
            immutable=["result_receipt"],
        )
        return receipt

    @app.put(PREFIX + "/tasks/{tid}/archive/output")
    async def output(
        request: Request, tid: str, x_p4_filename: str = Header(), x_p4_sha256: str = Header()
    ):
        task = await run_in_threadpool(workspace.leased, request, tid)
        if task["tool"] in ("bape", "rapido", "columbia", "rituals"):
            raise HTTPException(403, task["tool"].upper() + "_SERVER_COMPUTATION_REQUIRED")
        result = task.get("result")
        if not result:
            raise HTTPException(409, "RESULT_REQUIRED")
        content = await read_body(request)
        if (
            len(content) != result["output_size"]
            or hashlib.sha256(content).hexdigest() != result["output_sha256"]
            or x_p4_sha256 != result["output_sha256"]
        ):
            raise HTTPException(422, "OUTPUT_BINDING_MISMATCH")
        suffix, mime = (".csv", "text/csv") if task["tool"] == "bape" else (".zip", "application/zip")
        item = ArchiveFile(
            "result", "audit_package", safe_name(unquote(x_p4_filename), suffix), mime, content
        )
        snapshot = await run_in_threadpool(
            workspace.stage, task, "output", task["result_receipt"]["result_id"], item
        )
        if snapshot["state"] != "VERIFIED":
            raise HTTPException(503, "OUTPUT_RECEIPT_PENDING")
        return snapshot

    def require_coupon_scope(task):
        if (chrome_coupon is None or chrome_coupon.BINDING not in task
                or task.get("application_id") != chrome_coupon.APP
                or task.get("operation") != "coupon" or task.get("brand") != "RAPIDO"
                or (task.get("brand_id"), task.get("shop_id"), task.get("tool")) != chrome_coupon.SCOPES[chrome_coupon.APP]):
            raise HTTPException(404, "TASK_NOT_FOUND")

    if enrolled_review_profile and not af_hco_review_only and "rapido" in tools:
        @app.post(PREFIX + "/tasks/{tid}/coupon-archive/retry")
        def retry_coupon_archive(request: Request, tid: str):
            task = workspace.owned(request, tid, "execute")
            require_coupon_scope(task)
            return retry_owned_archive(request, tid, task)

    if enrolled_review_profile and not af_hco_review_only and "bape" in tools:
        @app.post(PREFIX + "/tasks/{tid}/bape-archive/retry")
        def retry_bape_archive(request: Request, tid: str):
            task = workspace.owned(request, tid, "execute")
            if (task.get("export_confirmed") is not True or task.get("tool") != "bape"
                    or task.get("brand") != "BAPE" or task.get("operation") != "price_review"
                    or not chrome_bape.browser_creation(workspace, task)):
                raise HTTPException(404, "TASK_NOT_FOUND")
            return retry_owned_archive(request, tid, task)

    @app.post(PREFIX + "/tasks/{tid}/archive/retry")
    def retry_archive(request: Request, tid: str):
        return retry_owned_archive(request, tid, workspace.owned(request, tid, "execute"))

    def retry_owned_archive(request, tid, task):
        if "_chrome_coupon_binding" in task:
            require_coupon_scope(task)
            workspace.owned(request, tid, "file.upload")
            workspace.owned(request, tid, "view")
            if task.get("coupon_review_pending"):
                app.state.brand_reviews.finish_coupon_review(task)
            elif task.get("result") and task["_pilot_archive"].get("output", {}).get("state") != "VERIFIED":
                app.state.brand_reviews.archive_capture(task, task["coupon_capture"])
            return workspace.detail(request, tid)
        if task.get("export_confirmed") is True:
            workspace.owned(request, tid, "file.upload")
            workspace.owned(request, tid, "view")
            chrome_bape.available(task)
        if workspace.service is None:
            raise HTTPException(503, "CORE_FILE_SERVICE_UNAVAILABLE")
        authority.bind(request, task)
        snapshot = workspace.state.retry(task, ServiceFileArchive(workspace.service))
        if any(snapshot[phase]["state"] == "PENDING" for phase in ("inputs", "output")):
            raise HTTPException(503, "FILE_RECEIPT_PENDING")
        if task["tool"] == "rituals" or task.get("export_confirmed") is True:
            return workspace.detail(request, tid)
        return workspace.public(workspace.require_tool(tid))

    @app.get(PREFIX + "/tasks/{tid}/audit")
    def audit(request: Request, tid: str):
        task = workspace.detail(request, tid)
        return {
            k: task.get(k)
            for k in (
                "task_id",
                "revision",
                "state",
                "employee_id",
                "standard_sha256",
                "execution_id",
                "dispatch_issued_at",
                "result_receipt",
                "review_outcome",
                "file_archive",
            )
        }

    def saved(request, tid, file_id):
        task = workspace.owned(request, tid, "view")
        snapshot = workspace.state.snapshot(task)
        archives = [snapshot[phase] for phase in ("inputs", "output")]
        if task.get('tool') == 'rapido' and task.get('operation') == 'coupon':
            archives.extend(row for row in snapshot.get('coupon_history', []) if row.get('state') == 'VERIFIED')
        for archive in archives:
            for item in archive["files"]:
                if item.get("file_id") == file_id:
                    if ((task["tool"] == "rituals" or task.get("export_confirmed") is True)
                            and archive is snapshot["output"]
                            and not workspace.executions.project(request, task).get("result")):
                        raise HTTPException(409, "OUTPUT_RECEIPT_PENDING")
                    return task, item
        raise HTTPException(404, "FILE_NOT_FOUND")

    @app.post(PREFIX + "/tasks/{tid}/files/{file_id}/access-authorizations")
    def grant(request: Request, tid: str, file_id: str):
        return authority.download(request, *saved(request, tid, file_id))

    @app.get(PREFIX + "/tasks/{tid}/files/{file_id}")
    def download(request: Request, tid: str, file_id: str, authorization_id: str):
        task, item = saved(request, tid, file_id)
        content = authority.download(request, task, item, authorization_id)
        if len(content) != item["size"] or hashlib.sha256(content).hexdigest() != item["sha256"]:
            raise HTTPException(503, "FILE_INTEGRITY_FAILED")
        return Response(
            content,
            media_type=item["mime"],
            headers={
                "Content-Disposition": "attachment; filename*=UTF-8''" + quote(item["name"], safe=""),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    if not af_hco_review_only:
        if "bape" in tools:
            from .bape_routes import install_bape_routes
            install_bape_routes(app)
        if "rituals" in tools:
            from .rituals_enrollment import install
            install(app, workspace, PREFIX, read_body)
        if tools.intersection({"rapido", "columbia"}):
            from .brand_review import install_brand_routes
            install_brand_routes(app)
        if enrolled_review_profile:
            if workspace_clients is not None and "rapido" in tools:
                from rapido_platform import install_promotions
                install_promotions(app, workspace, workspace_clients, read_body)
            from .brand_execution import ReviewExecutions
            workspace.executions = ReviewExecutions(app)
    return app
