"""RAPIDO P4 路由。所有状态转换均经当前员工的 Core 工作区。"""

from base64 import b64encode
from datetime import datetime
from hashlib import sha256
import json
import re
from threading import Lock
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
import httpx
from pydantic import BaseModel, ConfigDict, Field
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..core_files import FileArchiveError, canonical, digest
from ..core_service_files import FILE_RETENTION_EXPIRED_CODE
from ..runtime_base import ReviewRuntime
from . import promotion_engine as promotion
from ._workspace import Workspace, attachment, metadata, public, request_key, timestamp, writable
from .coupon_engine import evaluate_coupon_capture, reference_rules, validate_ids
from .domain import APPLICATION_ID, MAX_STANDARD_BYTES, MAX_WORKBOOK_BYTES, RAPIDO_BRAND_ID, SHOP_ID, XLSX
from .listing_engine import generate_products, review_listing_after, review_listing_before
from .price_engine import run_price_review
from .workbooks import build_generated_products_xlsx, read_workbook_sheets

_PREFIX = "/api/p4/v1/rapido"
_SCOPE = {"brand_id": RAPIDO_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID}
_KEY = Header(alias="Idempotency-Key", pattern=r"^[A-Za-z0-9_-]{1,128}$")


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Issue(_Input):
    item_key: str = Field(min_length=1)
    handled: bool
    note: str = ""


class _CouponTask(_Input):
    coupon_ids: list[str]
    reference_rules: dict | None = None


class _Capture(_Input):
    packet: dict


class _Opinion(_Input):
    coupon_id: str
    status: Literal["passed", "problem"]
    note: str = Field(default="", max_length=500)


class _Reviews(_Input):
    expected_revision: int = Field(ge=1)
    reviews: list[_Opinion] = Field(default_factory=list, max_length=500)
    finalize: bool = False


class _Activity(_Input):
    scope: dict


class _Template(_Activity):
    coverage: Literal["RAPIDO", "RAPIDO_BEANPOLE"]


class _Confirmation(_Template):
    expected_version: int = Field(ge=1)
    content: dict
    standard_sha256: str


class _PromotionCapture(_Activity):
    packet: dict
    listing: dict
    evidence: dict | None = None


class _ReviewRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request):
            try:
                response = await handler(request)
            except HTTPException as exc:
                response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
            except (RequestValidationError, MultiPartException, json.JSONDecodeError):
                response = JSONResponse({"detail": "请核对必填项和提交格式后重试。"}, status_code=422)
            except ValueError as exc:
                response = JSONResponse({"detail": str(exc)}, status_code=422)
            except (FileArchiveError, httpx.HTTPError) as exc:
                expired = str(exc) == FILE_RETENTION_EXPIRED_CODE or (
                    isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 410)
                response = JSONResponse({"detail": FILE_RETENTION_EXPIRED_CODE if expired else "ARCHIVE_UNCONFIRMED"},
                                        status_code=410 if expired else 503)
            response.headers["Cache-Control"] = "no-store"
            return response

        return handle


def _multipart(required, *, optional=(), options=(), limit=MAX_WORKBOOK_BYTES):
    async def parse(request: Request):
        roles = set(required) | set(optional)
        budget = len(roles) * limit + 1024**2

        async def bounded():
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > budget:
                    raise HTTPException(413, "UPLOAD_TOO_LARGE")
                yield chunk

        if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
            raise HTTPException(422, "MULTIPART_REQUIRED")
        parser = MultiPartParser(request.headers, bounded(), max_files=len(roles), max_fields=len(options)+len(_SCOPE))
        # Prevent Starlette from spooling larger in-memory previews to a temporary file.
        parser.spool_max_size = budget
        form = await parser.parse()
        try:
            if (len(form) != len(form.multi_items()) or not set(required) <= form.keys()
                    or form.keys() - roles - set(options) - _SCOPE.keys()):
                raise ValueError("请检查必传文件和重复字段。")
            if any(k in form and form[k] != v for k, v in _SCOPE.items()):
                raise HTTPException(404, "REVIEW_SCOPE_NOT_FOUND")
            uploads, params = {}, {}
            for role, item in form.items():
                if role in roles:
                    if (not isinstance(item, UploadFile) or not item.filename or len(item.filename) > 255
                            or re.search(r"[/\\\x00-\x1f]", item.filename) or not item.filename.lower().endswith(".xlsx")):
                        raise ValueError("请上传文件名有效的 .xlsx 工作簿。")
                    if item.size > limit:
                        raise HTTPException(413, "UPLOAD_TOO_LARGE")
                    raw = await item.read()
                    uploads[role] = metadata(item.filename, XLSX, raw), raw
                elif role in options:
                    if not isinstance(item, str):
                        raise ValueError("请检查表单选项。")
                    params[role] = item
            return uploads, params
        finally:
            await form.close()
    return Depends(parse)


def _conclusion(result):
    counts = result["counts"]
    complete = bool(result["results"]) and not result.get("sourceOnly") and not any(
        counts[key] for key in ("待确认", "冲突", "缺失"))
    return {**result.get("summary", {}), "counts": counts, "complete": complete,
            "outcome": "UNKNOWN" if not complete else "FAIL" if counts["不一致"] else "PASS"}


def _prepared(task):
    if task["state"] != "PREPARED":
        raise HTTPException(409, "CAPTURE_ALREADY_SUBMITTED")


def _check_archive_size(result, raw=b""):
    # Core caps workspace payloads at 12 MiB and individual service files at 10 MiB.
    # Reject oversized data before reserving a capture or uploading any originals.
    if len(raw) > MAX_WORKBOOK_BYTES or len(canonical(result)) > 12 * 1024**2:
        raise HTTPException(413, "复核明细超过归档容量，请缩小本批范围后重试。")


def _record_capture(current, checksum, files, result, summary, state):
    _prepared(current)
    pending = current["_pilot_archive"].get("pending_capture")
    if not pending or pending["sha256"] != checksum:
        raise HTTPException(409, "CAPTURE_PENDING")
    current.update(capture_sha256=checksum, captured_at=pending["captured_at"], files=files,
                   result=result, summary=summary, state=state)
    if state == "COMPLETED":
        current["retention_lifecycle"] = "TERMINAL"
    del current["_pilot_archive"]["pending_capture"]


def _save_reviews(task, body):
    if task["state"] == "COMPLETED":
        raise HTTPException(409, "TASK_ALREADY_FINALIZED")
    if task["state"] != "REVIEWING":
        raise HTTPException(409, "COUPON_NOT_REVIEWING")
    if task["revision"] != body.expected_revision:
        raise HTTPException(409, "REVISION_CONFLICT")
    changes = {opinion.coupon_id: opinion for opinion in body.reviews}
    if len(changes) != len(body.reviews) or changes.keys() - set(task["coupon_ids"]):
        raise ValueError("请逐张确认本单优惠券，不能重复或填写其他券。")
    reviews = dict(task.get("reviews", {}))
    for row in task["result"]["records"]:
        key = row["key"]
        if key in changes:
            opinion = changes[key]
            reviews[key] = {"status": opinion.status, "note": opinion.note}
    complete = len(reviews) == len(task["coupon_ids"])
    if body.finalize and not complete:
        raise HTTPException(422, "COUPON_REVIEW_INCOMPLETE")
    task["reviews"] = reviews
    for row in task["result"]["records"]:
        review = reviews.get(row["key"])
        if review:
            row.update(status=review["status"], note=review["note"])
    problems = sum(review["status"] == "problem" for review in reviews.values())
    task["summary"].update(reviewed=len(reviews), problems=problems)
    if body.finalize:
        task.update(state="COMPLETED", retention_lifecycle="TERMINAL")
        task["summary"].update(complete=True, outcome="FAIL" if problems else "PASS")


class RapidoReviewModule:
    name = "rapido"

    def __init__(self, *, bind_original=None):
        self.bind_original = bind_original

    def build_router(self, runtime: ReviewRuntime):
        router = APIRouter(prefix=_PREFIX, route_class=_ReviewRoute)
        workspace = Workspace(runtime, self.bind_original)
        publish = Lock()

        def require(*actions):
            def authorize(request: Request):
                for key, value in _SCOPE.items():
                    if any(v != value for v in request.query_params.getlist(key)):
                        raise HTTPException(404, "REVIEW_SCOPE_NOT_FOUND")
                return runtime.authorize(request, brand_id=RAPIDO_BRAND_ID, application_id=APPLICATION_ID, actions=actions)
            return Depends(authorize)

        view = require("view")
        execute = require("execute")
        upload = require("execute", "file.upload")

        @router.get("/tasks")
        def history(owner=view, cursor: str = "0", idempotency_key: str | None = None):
            if not re.fullmatch("[0-9]+", cursor):
                raise ValueError("请使用任务列表返回的翻页位置。")
            return workspace.page(owner, cursor, request_key(owner, idempotency_key) if idempotency_key else None)

        @router.get("/tasks/{task_id}")
        def detail(task_id: str, owner=view):
            return public(workspace.get(owner, task_id))

        @router.get("/tasks/{task_id}/files/{file_role}")
        def download(request: Request, task_id: str, file_role: str, owner=view):
            return workspace.download(request, workspace.get(owner, task_id), file_role)

        @router.post("/tasks/{task_id}/issue-handling")
        def issue(task_id: str, body: _Issue, owner=execute):
            def apply(task):
                if task["state"] != "COMPLETED" or not body.item_key.strip():
                    raise HTTPException(409, "ISSUE_HANDLING_UNAVAILABLE")
                item = {**body.model_dump(), "employee_id": owner, "updated_at": timestamp()}
                task.setdefault("issue_history", []).append(item)
                task.setdefault("issue_handling", {})[body.item_key] = item
            return public(workspace.change(owner, task_id, ("listing_before", "listing_after"), apply))

        @router.post("/listing-before/generate-products")
        def generate(owner=execute, form=_multipart(("original", "rules"), options=("size_mode",))):
            uploads, params = form
            output = generate_products(**{k: read_workbook_sheets(raw) for k, (_, raw) in uploads.items()}, **params)
            raw = build_generated_products_xlsx(output.pop("sheets")[0])
            return {**output, "filename": "生成商品信息.xlsx", "content_base64": b64encode(raw).decode(),
                    "sha256": sha256(raw).hexdigest()}

        def spreadsheet(request, owner, key, operation, form, review):
            uploads, params = form
            if operation == "listing_before":
                params.setdefault("size_mode", "new")
            if "mapping" in params:
                params["mapping"] = json.loads(params["mapping"])
            result = review(**{k: read_workbook_sheets(raw) for k, (_, raw) in uploads.items()}, **params)
            _check_archive_size(result)
            summary = _conclusion(result)
            inputs = {k: item for k, (item, _) in uploads.items()}
            task = workspace.create(owner, request_key(owner, key), operation, parameters=params,
                                    standard_sha256=digest([operation, inputs, params]), files=inputs)
            if task["state"] == "COMPLETED":
                return public(task)
            writable(task, operation)
            _prepared(task)
            files = workspace.archive(request, task, uploads, original=True)

            def complete(current):
                _prepared(current)
                current.update(files=files, state="COMPLETED", retention_lifecycle="TERMINAL",
                               result=result, summary=summary)
            return public(workspace.change(owner, task["task_id"], (operation,), complete))

        @router.post("/listing-before/reviews", status_code=201)
        def listing_before(request: Request, key: str = _KEY, owner=upload,
                           form=_multipart(("processed", "rules"), optional=("original",), options=("size_mode",))):
            return spreadsheet(request, owner, key, "listing_before", form, review_listing_before)

        @router.post("/listing-after/reviews", status_code=201)
        def listing_after(request: Request, key: str = _KEY, owner=upload,
                          form=_multipart(("backend",), optional=("listing", "price", "commission", "follow"),
                                          options=("mapping",))):
            return spreadsheet(request, owner, key, "listing_after", form, review_listing_after)

        @router.post("/price/reviews", status_code=201)
        def price(request: Request, key: str = _KEY, owner=upload,
                  form=_multipart(("backend",), optional=("price", "time"))):
            return spreadsheet(request, owner, key, "price", form, run_price_review)

        @router.post("/coupons/tasks", status_code=201)
        def coupons(body: _CouponTask, key: str = _KEY, owner=execute):
            frozen = {"coupon_ids": validate_ids(body.coupon_ids), "reference_rules": reference_rules(body.reference_rules)}
            return public(workspace.create(owner, request_key(owner, key), "coupon", standard_sha256=digest(frozen),
                                           **frozen, summary={"complete": False, "outcome": "UNKNOWN",
                                                              "coupon_count": len(body.coupon_ids)}))

        @router.post("/coupons/tasks/{task_id}/capture")
        def capture_coupon(request: Request, task_id: str, body: _Capture, owner=execute):
            task = workspace.get(owner, task_id)
            writable(task, "coupon")
            raw = canonical(body.packet)
            checksum = sha256(raw).hexdigest()
            if task.get("capture_sha256") == checksum:
                return public(task)
            _prepared(task)
            at = task["_pilot_archive"].get("pending_capture", {}).get("captured_at", timestamp())
            result = evaluate_coupon_capture(task, body.packet, now=datetime.fromisoformat(at))
            _check_archive_size(result, raw)
            reserved = workspace.reserve_capture(task, checksum, at)
            files = workspace.archive(request, reserved, {
                "capture": (metadata("coupon-capture.json", "application/json", raw), raw),
            }, original=False)

            def finish(current):
                _record_capture(current, checksum, files, result, task["summary"], "REVIEWING")
            return public(workspace.change(owner, task_id, ("coupon",), finish))

        @router.post("/coupons/tasks/{task_id}/reviews")
        def reviews(task_id: str, body: _Reviews, owner=execute):
            return public(workspace.change(owner, task_id, ("coupon",), lambda current: _save_reviews(current, body)))

        @router.post("/coupons/tasks/{task_id}/cancel")
        def cancel(task_id: str, owner=execute):
            def apply(task):
                if task["state"] != "PREPARED" or task["_pilot_archive"].get("pending_capture"):
                    raise HTTPException(409, "CANCEL_FORBIDDEN")
                task.update(state="CANCELLED", retention_lifecycle="TERMINAL")
            return public(workspace.change(owner, task_id, ("coupon",), apply))

        @router.post("/promotions/templates")
        def template(body: _Template, owner=execute):
            raw = promotion.standard_template(body.scope, coverage=body.coverage)
            return attachment(raw, "常规促销复查标准.xlsx", XLSX)

        def preview(owner, scope, coverage, content):
            checksum = promotion.checked_standard(scope, coverage, content, owner)
            latest = workspace.latest(owner, scope["rule_id"])
            version = latest["version"] + int(checksum != latest["standard_sha256"]) if latest else 1
            return {"scope": scope, "coverage": coverage, "content": content, "standard": content["standard"],
                    "standard_sha256": checksum, "next_version": version}

        @router.post("/promotions/standards/preview-manual")
        def preview_manual(body: dict, owner=execute):
            content = promotion.preview_manual_standard(body)
            return preview(owner, body["scope"], body["coverage"], content)

        @router.post("/promotions/standards/preview-file")
        def preview_file(owner=execute, form=_multipart(("file",), options=("scope", "coverage"), limit=MAX_STANDARD_BYTES)):
            uploads, params = form
            scope = json.loads(params.get("scope", ""))
            coverage = params.get("coverage")
            content = promotion.read_standard_file(uploads["file"][1], scope, coverage=coverage)
            return preview(owner, scope, coverage, content)

        @router.post("/promotions/standards/confirm", status_code=201)
        def confirm(body: _Confirmation, key: str = _KEY, owner=execute):
            checksum = promotion.checked_standard(body.scope, body.coverage, body.content, owner)
            if checksum != body.standard_sha256:
                raise HTTPException(422, "STANDARD_DIGEST_MISMATCH")
            with publish:
                return public(workspace.confirm(owner, body.scope, body.coverage, body.content,
                                                checksum, body.expected_version))

        @router.get("/promotions/standards")
        def standards(rule_id: str | None = None, owner=view):
            return {"items": workspace.standards(owner, rule_id)}

        @router.post("/promotions/reviews/prepare", status_code=201)
        def prepare(body: _Activity, key: str = _KEY, owner=execute):
            scope = body.scope
            if not promotion.valid_registration(scope):
                raise ValueError("请从活动列表重新选择名称、编号和档期完整的活动。")
            token = request_key(owner, key)
            previous = workspace.page(owner, key=token)["items"]
            if previous:
                task = workspace.get(owner, previous[0]["task_id"])
                if task["operation"] != "promotion_review" or task["scope"] != scope:
                    raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
                return public(task)
            latest = workspace.latest(owner, scope["rule_id"])
            if latest and any(latest["scope"][k] != scope[k] for k in ("name", "kind")):
                raise HTTPException(409, "STANDARD_ACTIVITY_MISMATCH")
            return public(workspace.create(
                owner, token, "promotion_review", scope=scope, rule_id=scope["rule_id"],
                expected_standard_version=latest["version"] if latest else None,
                expected_standard_sha256=latest["standard_sha256"] if latest else None,
                summary={"complete": False, "outcome": "UNKNOWN"},
            ))

        @router.post("/promotions/reviews/{task_id}/capture")
        def capture_promotion(request: Request, task_id: str, body: _PromotionCapture, owner=execute):
            task = workspace.get(owner, task_id)
            writable(task, "promotion_review")
            checksum = digest(body.model_dump())
            if task.get("capture_sha256") == checksum:
                return public(task)
            _prepared(task)
            latest = workspace.current_standard(task)
            if body.scope != task["scope"]:
                raise ValueError("采集活动与准备时不一致，请核实原活动。")
            if any(type(body.listing.get(k)) is not int or body.listing[k] < 1 for k in ("total", "pages")):
                raise ValueError("活动列表页数或数量不完整，请重新采集。")
            inspection = promotion.inspect_promotion_capture(body.scope, body.packet)
            brands = promotion.brand_counts(body.packet.get("selection"), body.evidence)
            at = task["_pilot_archive"].get("pending_capture", {}).get("captured_at", timestamp())
            if latest:
                standard = workspace.get(owner, latest["task_id"])
                if ("content" not in standard or promotion.checked_standard(
                        standard["scope"], standard["coverage"], standard["content"], owner
                ) != task["expected_standard_sha256"]):
                    raise HTTPException(409, "STANDARD_UNAVAILABLE")
                comparison = promotion.compare_promotion_live(
                    standard["content"], inspection["actual"], at, coverage=standard["coverage"], brand_evidence=brands)
            else:
                comparison = {"outcome": "UNKNOWN", "differences": [], "missing_codes": [], "extra_codes": [],
                              "excluded_selected": [], "issues": ["本场尚无已确认标准，仅展示商家实况。"]}
            result = {"inspection": inspection, "brand_counts": brands, "comparison": comparison}
            outcome = comparison["outcome"]
            summary = {"outcome": outcome, "complete": outcome != "UNKNOWN",
                       "difference_count": len(comparison["differences"]), "issue_count": len(comparison["issues"]),
                       "missing_count": len(comparison["missing_codes"]), "extra_count": len(comparison["extra_codes"]),
                       "excluded_selected_count": len(comparison["excluded_selected"])}
            raw = canonical({"capture": body.model_dump(), "result": result, "captured_at": at,
                             "expected_standard_version": task["expected_standard_version"],
                             "expected_standard_sha256": task["expected_standard_sha256"]})
            _check_archive_size(result, raw)
            reserved = workspace.reserve_capture(task, checksum, at)
            files = workspace.archive(request, reserved, {
                "report": (metadata("promotion-review.json", "application/json", raw), raw),
            }, original=False)

            def finish(current):
                # A confirmation can also arrive while reporting or waiting for a file receipt.
                workspace.current_standard(current)
                _record_capture(current, checksum, files, result, summary, "COMPLETED")
            with publish:
                return public(workspace.change(owner, task_id, ("promotion_review",), finish))

        return router
