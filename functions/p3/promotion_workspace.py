"""Read-only, request-scoped Excel exchange for the existing task launcher."""

from base64 import b64decode, b64encode
from hashlib import sha256
import re

from .auth import PROMOTION_APPS
from .promotion_preview import promotion_preview
from .validation import PreviewError, fields


KINDS = {"COUPON": "普通券", "LADDER": "阶梯券", "SALE": "折扣专区"}
OPERATIONS = {"template": (), "preview": ("file_base64",), "export": ("file_base64", "preview_sha256")}
MAX_FILE_BYTES = 1_500_000
MESSAGES = {
    "INVALID_PRICE": "金额须大于零，最多保留两位小数。请核对售价或档位。",
    "INVALID_DISCOUNT": "折扣须大于 0 且小于 10，请按折数填写。",
    "INVALID_WINDOW": "结束时间须晚于开始时间，请分别检查领券和用券时段。",
    "INVALID_TIMESTAMP": "请按模板格式填写完整的日期和时间。",
    "BEIJING_TIME_REQUIRED": "请按北京时间填写领券和用券时段。",
    "INVALID_QUANTITY_OR_LIMIT": "发放量上限为一千万张，每人限领不能超过发放量。",
    "POSITIVE_INTEGER_REQUIRED": "请检查发放量、每人限领和件数是否为正整数。",
    "PRIVATE_QR_REQUIRED": "仅支持非公开扫码领券，请核对领取方式。",
    "INVALID_THRESHOLD_UNIT": "请核对门槛类型，普通券只支持按金额设置。",
    "IMPORTED_PLU_SCOPE_REQUIRED": "请只填写参与活动的整款商品，不指定规格或排除商品。",
    "THRESHOLDS_NOT_INCREASING": "请按门槛从低到高填写档位，不能重复。",
    "REDUCTION_EXCEEDS_THRESHOLD": "减免金额不能超过对应门槛金额。",
    "UNEXPECTED_PREVIOUS": "新建活动不能填写原清单，请核对活动类型。",
    "ACTIVITY_SCOPE_MISMATCH": "原清单与替换活动不一致，请核对活动和参活范围。",
    "DUPLICATE_PREVIOUS_PRODUCT": "原清单有重复商品，请去重后重新选择文件。",
    "DUPLICATE_TARGET": "参活商品编码重复，请去重后重新选择文件。",
    "VERIFY_TEMPLATE_LIMIT": "参活商品最多一万款，请核实商品范围。",
    "TEMPLATE_PLACEHOLDER": "商品编码中仍有模板占位内容，请改成实际商品编码。",
    "INVALID_PRODUCT_CODE": "商品编码不能包含空格，请按文本格式填写。",
    "AMBIGUOUS_SALE_GROUP": "同一分区、性别和分类对应多个小类，请核对分区小类表。",
    "SALE_GROUP_ROLE_CONFLICT": "分区、小类和通用标签不能混用，请核对标签。",
    "AMBIGUOUS_SALE_NAVIGATION": "导航有重复或冲突，请核对分区及对应标签。",
    "INVALID_VISIBILITY": "请按模板说明填写导航是否显示。",
}


def _file(encoded):
    if not isinstance(encoded, str) or not encoded:
        raise PreviewError("WORKBOOK_REQUIRED", message="请选择已填写的 Excel 文件。")
    try:
        raw = b64decode(encoded, validate=True)
    except ValueError as exc:
        raise PreviewError("INVALID_WORKBOOK", message="文件传输不完整，请重新选择文件。") from exc
    if len(raw) > MAX_FILE_BYTES:
        raise PreviewError("REQUEST_TOO_LARGE", status=413, message="文件超过 1.5 MB，请精简后重新选择。")
    return raw


def _validation_message(exc):
    message = MESSAGES.get(exc.code, "请对照模板检查必填项和填写格式，修改后重新选择文件。")
    match = re.match(r"tiers\[(\d+)\]", exc.field or "")
    if match:
        return f"第{int(match[1]) + 1}档，{message}"
    return message


def promotion_workspace(request, brand_id, application_id, employee):
    from .promotion_workbook import WorkbookError, input_template, read_workbook, result_workbook

    operation = request.get("operation") if isinstance(request, dict) else None
    if not isinstance(operation, str) or operation not in OPERATIONS:
        raise PreviewError("INVALID_OPERATION")
    fields(request, "request", ("operation", "kind", *OPERATIONS[operation]))
    kind = request["kind"]
    if not isinstance(kind, str) or kind not in KINDS:
        raise PreviewError("UNSUPPORTED_PROMOTION")
    brand = PROMOTION_APPS[application_id]
    scope = {"brand_id": brand_id, "application_id": application_id, "kind": kind, "writes_performed": 0}

    def download(suffix, content):
        return {**scope, "filename": f"{brand}-{KINDS[kind]}-{suffix}.xlsx",
                "file_base64": b64encode(content).decode("ascii")}

    try:
        if operation == "template":
            return download("填写模板", input_template(brand, brand_id, kind))
        raw = _file(request["file_base64"])
        data = read_workbook(raw, brand, brand_id, kind)
        if data.get("kind") != kind:
            raise PreviewError("PROMOTION_KIND_MISMATCH", message="活动类型与模板不一致，请重新选择。")
        try:
            preview = promotion_preview(data, brand=brand, shop=brand_id)
        except PreviewError as exc:
            raise PreviewError(exc.code, exc.field, message=_validation_message(exc)) from exc

        # Bind the reviewed values to the original bytes and current employee. This
        # is a consistency check, never a substitute for fresh Core authorization.
        digest = sha256(raw).hexdigest()
        binding = "\n".join((employee, application_id, brand_id, kind, digest, preview["preview_sha256"]))
        preview.update(scope, file_sha256=digest, preview_sha256=sha256(binding.encode()).hexdigest())
        if operation == "preview":
            return preview
        if request["preview_sha256"] != preview["preview_sha256"]:
            raise PreviewError("STALE_PREVIEW", status=409, message="文件或核对范围已变化，请重新选择文件并预览。")
        if preview["status"] != "PREVIEW_READY" or preview["issues"]:
            raise PreviewError("PREVIEW_BLOCKED", message="还有待核对项，请修正后重新预览。")
        return download("待核对", result_workbook(preview))
    except WorkbookError as exc:
        raise PreviewError("INVALID_WORKBOOK", message=str(exc)) from exc
