"""Rituals routes, scoped task transitions and recovery on the original task."""

from inspect import signature
import time

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute

from ..core_files import canonical, digest
from ..runtime_base import ReviewRuntime
from ..workspace_store import RETENTION_STATE_DETAIL_PRUNED, default_summary_projection
from .archive import archive_files, download_file
from .domain import (
    APPLICATION_ID, EXECUTION_CONTRACT, RITUALS_BRAND_ID, SHOP_ID, CapturesSubmission,
    CollectionStateUpdate, ConfirmReviewPayload, StandardRow, validate_channel_shops,
)
from .engine import verify_rituals_batch
from .pdf_source import PdfError, render_pdf_page_png
from .reports import build_audit_zip
from .uploads import Source, inspect_sources, inspection_form, preparation_form, recheck_confirmation, render_form
from .verifier import validate_and_normalize_captures


SCOPE = (RITUALS_BRAND_ID, APPLICATION_ID)
_ACTIVE = {"PREPARED", "COLLECTING", "PAUSED"}
_KEY = r"^[A-Za-z0-9_-]{1,128}$"


def _owned(task, owner):
    identity = task.get("identity") or {}
    if task.get("employee_id") != owner or not isinstance(identity, dict):
        raise HTTPException(404, "TASK_NOT_FOUND")
    for record in (task, identity):
        if (record.get("employee_id", owner) != owner
                or record.get("brand_id", RITUALS_BRAND_ID) != RITUALS_BRAND_ID
                or record.get("application_id", APPLICATION_ID) != APPLICATION_ID):
            raise HTTPException(404, "TASK_NOT_FOUND")
    return task


def _check_current(task):
    if task.get("execution_contract") != EXECUTION_CONTRACT or task.get("summary_version") == "p4-review-v2":
        raise HTTPException(409, "HISTORICAL_TASK_READ_ONLY")


def _summary(task):
    # Older summaries contain the scope under identity. Never include source
    # rows, original documents or SKU detail in the permanent projection.
    summary = default_summary_projection({**(task.get("identity") or {}), **task})
    for key in ("execution_contract", "summary_version", "batch_id", "standard_sha256",
                "confirmation_sha256", "capture_sha256", "review_outcome", "review_result",
                "retention_state", "detail_pruned_at", "retention_days"):
        if key in task:
            summary[key] = task[key]
    if isinstance(task.get("result"), dict):
        result = task["result"]
        summary["result"] = {key: result[key] for key in ("status", "counts", "total", "complete") if key in result}
    return summary


def _owned_summary(row, owner):
    identity = row.get("identity") or {}
    if not isinstance(identity, dict):
        raise HTTPException(404, "TASK_NOT_FOUND")
    return _summary(_owned({**identity, **row}, owner))


def _public(task):
    output = _summary(task)
    if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
        return output
    for key in ("revision", "rows", "channel_shops", "collection_state", "result", "reviewed_at"):
        if key in task:
            output[key] = task[key]
    archive = task.get("file_archive") or task.get("_pilot_archive", {})
    if archive:
        output["file_archive"] = {
            phase: {
                "state": archive[phase].get("state"),
                "files": [{key: item[key] for key in ("file_id", "name", "size", "sha256", "role", "mime", "media_type")
                           if key in item} for item in archive[phase].get("files", [])],
            }
            for phase in ("inputs", "output") if phase in archive
        }
    return output


def _verified(task, phase):
    return task.get("file_archive", {}).get(phase, {}).get("state") == "VERIFIED"


def _can_collect(task):
    return (task.get("state") in _ACTIVE and not task.get("capture_sha256")
            and task.get("result") is None and _verified(task, "inputs"))


class _AuditRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request):
            try:
                return await handler(request)
            except RequestValidationError as exc:
                # Never echo merchant payloads or try to serialize non-finite inputs.
                raise HTTPException(422, "INVALID_AUDIT_REQUEST") from exc
            except PdfError as exc:
                raise HTTPException(413 if str(exc) == "FILE_TOO_LARGE" else 422, str(exc)) from exc

        return handle


class _Tasks:
    def __init__(self, runtime: ReviewRuntime):
        self.store = runtime.store
        self.files = runtime.files

    def get(self, task_id, owner):
        return _owned(self.store.get(task_id, scope=SCOPE), owner)

    def lookup(self, key, owner):
        matches = self.store.list(scope=SCOPE, owner=owner, idempotency_key=key)["items"]
        if not matches:
            return None
        row = _owned_summary(matches[0], owner)
        return self.get(row["task_id"], owner)

    def change(self, task_id, owner, transition):
        def guarded(task):
            _owned(task, owner)
            if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                raise HTTPException(409, "TASK_WORKSPACE_RETENTION_PRUNED")
            _check_current(task)
            transition(task)

        # Resolve the store's callback convention before making a write. A failed
        # transition must never be retried against a different revision.
        mutate = self.store.mutate
        keyword = "updater" if "updater" in signature(mutate).parameters else "transition"
        try:
            updated = mutate(task_id, scope=SCOPE, projector=_summary, **{keyword: guarded})
        except HTTPException as exc:
            if exc.detail == "TASK_WORKSPACE_RETENTION_PRUNED":
                # Core rejects a pruned write before invoking the ownership guard.
                self.get(task_id, owner)
            raise
        return _owned(updated, owner)

    def prepare(self, request, owner, key, sources: list[Source], review: ConfirmReviewPayload, shops):
        confirmation = review.model_dump(mode="json")
        fingerprint = digest(confirmation)
        task = self.lookup(key, owner)
        if task is not None:
            if task.get("confirmation_sha256") != fingerprint:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if (_verified(task, "inputs") or task.get("state") != "PREPARED"
                    or task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED):
                return task
        recheck_confirmation(sources, review)
        if task is None:
            fields = {
                "execution_contract": EXECUTION_CONTRACT, "shop_id": SHOP_ID, "tool": "rituals",
                "operation": "price", "state": "PREPARED", "channel_shops": shops,
                "batch_id": review.batch_id, "rows": confirmation["rows"],
                "standard_sha256": digest(confirmation["rows"]), "confirmation_sha256": fingerprint,
                "source_names": [source.name for source in sources],
                "file_archive": {"inputs": {"state": "PENDING", "files": []}},
            }
            task = _owned(self.store.create(scope=SCOPE, owner=owner, idempotency_key=key,
                                            fields=fields, projector=_summary), owner)
            if _verified(task, "inputs") or task.get("state") != "PREPARED":
                return task

        entries = [("confirmed-standard.json", "application/json", canonical(confirmation))]
        entries.extend((name, "application/pdf", source.content)
                       for name, source in zip(task["source_names"], sources, strict=True))
        receipt = archive_files(self.files, request, task, "inputs", entries)

        def confirm(current):
            if current["confirmation_sha256"] != fingerprint:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            if not _verified(current, "inputs"):
                current["file_archive"]["inputs"] = receipt

        return self.change(task["task_id"], owner, confirm)

    def capture(self, request, task_id, owner, submission: CapturesSubmission):
        task = self.get(task_id, owner)
        _check_current(task)
        if submission.standard_sha256 != task.get("standard_sha256"):
            raise HTTPException(422, "STANDARD_MISMATCH")
        fingerprint = digest(submission.model_dump(mode="json", exclude_unset=True)["captures"])
        if task.get("capture_sha256"):
            if task["capture_sha256"] != fingerprint:
                raise HTTPException(409, "CAPTURE_CONFLICT")
            if _verified(task, "output") or task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
                return task
        else:
            if not _can_collect(task):
                raise HTTPException(409, "CAPTURE_CONFLICT")
            if digest(task["rows"]) != task["standard_sha256"]:
                raise HTTPException(409, "STANDARD_MISMATCH")
            rows = [StandardRow.model_validate(row) for row in task["rows"]]
            now = time.time()
            try:
                catalogues = validate_and_normalize_captures(
                    rows, submission.captures, channel_shops=task["channel_shops"], now=now,
                )
                result = verify_rituals_batch(rows, catalogues, now=now)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc

            def freeze(current):
                if current.get("capture_sha256") == fingerprint:
                    return
                if (not _can_collect(current) or current["standard_sha256"] != submission.standard_sha256
                        or current["channel_shops"] != task["channel_shops"]):
                    raise HTTPException(409, "CAPTURE_CONFLICT")
                current.update(
                    capture_sha256=fingerprint, reviewed_at=now, review_outcome=result["status"], result=result,
                    review_result={
                        "producer": "FUNCTIONS", "complete": result["complete"], "outcome": result["status"],
                        "standard_sha256": submission.standard_sha256, "capture_sha256": fingerprint,
                        "result_sha256": digest(result),
                    },
                )
                current["file_archive"]["output"] = {"state": "PENDING", "files": []}

            # Reserve the fingerprint and report time before any external write.
            task = self.change(task_id, owner, freeze)
            if _verified(task, "output"):
                return task

        package = build_audit_zip(task["batch_id"], task_id, task["standard_sha256"],
                                  task["reviewed_at"], task["result"])
        output = archive_files(self.files, request, task, "output",
                               [("rituals-audit-report.zip", "application/zip", package)])

        def finish(current):
            if current.get("capture_sha256") != fingerprint:
                raise HTTPException(409, "CAPTURE_CONFLICT")
            if not _verified(current, "output"):
                current["file_archive"]["output"] = output
                current["state"] = "COMPLETED" if current["result"]["complete"] else "INCOMPLETE"

        return self.change(task_id, owner, finish)


class RitualsReviewModule:
    name = "rituals"

    def __init__(self, channel_shops: dict[str, str]):
        self.channel_shops = validate_channel_shops(channel_shops)

    def build_router(self, runtime: ReviewRuntime) -> APIRouter:
        router = APIRouter(prefix="/api/p4/v1/rituals/price-audit", route_class=_AuditRoute)
        tasks = _Tasks(runtime)

        def require(*actions):
            def employee(request: Request):
                return runtime.authorize(request, brand_id=RITUALS_BRAND_ID,
                                         application_id=APPLICATION_ID, actions=actions)
            return Depends(employee)

        view = require("view")
        execute = require("execute")
        upload = require("execute", "file.upload")

        @router.get("/config", dependencies=[view])
        def config():
            return {"brand_id": RITUALS_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID,
                    "execution_contract": EXECUTION_CONTRACT, "channel_shops": self.channel_shops}

        @router.post("/pdf-inspections", dependencies=[upload])
        def inspect(form=Depends(inspection_form)):
            return {"documents": inspect_sources(*form)}

        @router.post("/pdf-page-render", dependencies=[upload])
        def render(form=Depends(render_form)):
            png = render_pdf_page_png(*form)
            return Response(png, media_type="image/png", headers={"Cache-Control": "no-store"})

        @router.post("/preparations")
        def prepare(request: Request, owner=upload, idempotency_key: str = Header(pattern=_KEY),
                    form=Depends(preparation_form)):
            task = tasks.prepare(request, owner, idempotency_key, *form, self.channel_shops)
            return {"approved": _verified(task, "inputs"), "task": _public(task)}

        @router.get("/preparations")
        def lookup(owner=view, idempotency_key: str = Query(pattern=_KEY)):
            task = tasks.lookup(idempotency_key, owner)
            return {"found": task is not None, "task": _public(task) if task else None}

        @router.get("/tasks")
        def listing(cursor: str = "0", owner=view):
            page = tasks.store.list(scope=SCOPE, owner=owner, cursor=cursor)
            return {"items": [_owned_summary(item, owner) for item in page["items"]],
                    "next_cursor": page.get("next_cursor")}

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, owner=view):
            return {"task": _public(tasks.get(task_id, owner))}

        @router.post("/tasks/{task_id}/collection-state")
        def collection(task_id: str, data: CollectionStateUpdate, owner=execute):
            def update(task):
                if not _can_collect(task):
                    raise HTTPException(409, "COLLECTION_STATE_CONFLICT")
                task.update(state=data.phase, collection_state=data.model_dump(mode="json", exclude_none=True))

            return {"task": _public(tasks.change(task_id, owner, update))}

        @router.post("/tasks/{task_id}/cancel")
        def cancel(task_id: str, owner=execute):
            def update(task):
                if (task.get("state") not in {"PREPARED", "PAUSED"} or task.get("capture_sha256")
                        or task.get("result") is not None):
                    raise HTTPException(409, "CANNOT_CANCEL_INFLIGHT_OR_COMPLETED")
                task["state"] = "CANCELLED"

            return {"task": _public(tasks.change(task_id, owner, update))}

        @router.post("/tasks/{task_id}/captures")
        def capture(request: Request, task_id: str, data: CapturesSubmission, owner=execute):
            return {"task": _public(tasks.capture(request, task_id, owner, data))}

        @router.get("/tasks/{task_id}/files/{file_id}")
        def download(request: Request, task_id: str, file_id: str, owner=view):
            return download_file(tasks.files, request, tasks.get(task_id, owner), file_id)

        return router
