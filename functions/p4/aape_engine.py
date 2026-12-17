"""AAPE 仅核验销售价。登记范围和任务由服务端提供，不从采集材料推断。"""
from datetime import datetime, timedelta, timezone
import re

from fastapi import HTTPException

from .bape_engine import _review_catalog
from .bape_routes import validate_source_archive
from .core_files import digest


APPLICATION_ID = "p4-aape-price-verification"
_IDENTITY = ("brand_id", "application_id", "shop_id", "tool", "operation", "task_id", "execution_id")


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _export_time(value):
    # The merchant history displays creation times in Shanghai local time.
    if not _text(value) or ":" not in value:
        raise ValueError("AAPE_CAPTURE_TIMESTAMP_INVALID")
    instant = datetime.fromisoformat(value)
    if instant.tzinfo is None:
        instant = instant.replace(tzinfo=timezone(timedelta(hours=8)))
    return instant.astimezone(timezone.utc)


def _check_scope(task, scope, metadata):
    fixed = {"tool": "aape", "brand": "AAPE", "application_id": APPLICATION_ID}
    if (not isinstance(task, dict) or not isinstance(scope, dict)
            or any(task.get(k) != v or scope.get(k) != v for k, v in fixed.items())
            or task.get("operation") != "price_review"
            or scope.get("operation", "price_review") != task["operation"]
            or any(row.get("module_id", "P4") != "P4" for row in (task, scope))
            or any(not _text(task.get(k)) for k in _IDENTITY)
            or any(task[k] != scope.get(k) for k in ("brand_id", "shop_id"))
            or not re.fullmatch("[0-9]+", task["shop_id"])
            or not re.fullmatch("[A-Za-z0-9_-]{1,100}", task["task_id"])
            or not _text(task.get("standard_sha256")) or not isinstance(task.get("parameters"), dict)
            or not _text(scope.get("store_name")) or not _text(scope.get("contract_version"))):
        raise ValueError("AAPE_INPUT_SCOPE_MISMATCH")

    # 对应原采集器的全店 ZIP 契约，每一万个商品分一张工作簿。
    intent = metadata.get("intent") if isinstance(metadata, dict) else None
    if (not isinstance(intent, dict) or intent.get("store_name") != scope["store_name"]
            or intent.get("contract_version") != scope["contract_version"]
            or not _text(intent.get("operator_id")) or not re.fullmatch("[1-9][0-9]*", intent["operator_id"])
            or not isinstance(intent.get("baseline_ids"), (list, tuple))
            or not all(_text(value) for value in intent["baseline_ids"])
            or len(set(intent["baseline_ids"])) != len(intent["baseline_ids"])
            or any(type(intent.get(k)) is not int or intent[k] <= 0
                   for k in ("expected_products", "expected_skus", "expected_parts"))
            or intent["expected_parts"] != (intent["expected_products"] + 9999) // 10000):
        raise ValueError("AAPE_CAPTURE_SCOPE_MISMATCH")
    try:
        start = _export_time(intent["submitted_after"])
        created = _export_time(metadata["file"]["created_at"])
        downloaded = _export_time(metadata["file"]["downloaded_at"])
        # Match the original collector's two-second export-history tolerance.
        if created < start - timedelta(seconds=2) or downloaded < max(start, created):
            raise ValueError
    except (KeyError, TypeError, ValueError, OverflowError):
        raise ValueError("AAPE_CAPTURE_TIMESTAMP_INVALID") from None


def review_aape(task, standard, capture, metadata, *, scope):
    """用已冻结的原表、列映射和原始导出重算。返回待归档内容，不写入或宣告归档成功。"""
    _check_scope(task, scope, metadata)
    try:
        validate_source_archive(standard)
    except HTTPException as exc:
        raise ValueError("AAPE_INVALID_WORKBOOK") from exc
    try:
        computed = _review_catalog(task, standard, capture, metadata, brand_code="AAPE")
    except (KeyError, TypeError) as exc:
        raise ValueError("AAPE_CAPTURE_METADATA_INVALID") from exc
    # 即使两次核价金额相同，换任务、执行、映射或原始证据也不能沿用原回执。
    binding = digest({"identity": {k: task[k] for k in _IDENTITY},
                      "parameters": task["parameters"], "standard_sha256": task["standard_sha256"],
                      "capture_sha256": computed["capture_sha256"], "metadata": metadata})
    result = {**computed["result"], "input_binding_sha256": binding}
    receipt = {"task_id": task["task_id"], "execution_id": task["execution_id"],
               "result_id": task["task_id"], "result_sha256": digest(result)}
    if (task.get("result_receipt") is not None and task["result_receipt"] != receipt
            or task.get("capture_sha256") is not None and task["capture_sha256"] != computed["capture_sha256"]):
        raise ValueError("AAPE_RESULT_RECEIPT_CONFLICT")
    return {
        **computed, "result": result, "result_receipt": receipt,
        "collection": {"state": "COMPLETE", "complete": True,
                       "recordCount": computed["summary"]["catalog_skus"], "fileCount": 1},
        "review_result": {"producer": "FUNCTIONS", "complete": result["complete"],
                          "outcome": result["outcome"], "result_sha256": receipt["result_sha256"],
                          "standard_sha256": task["standard_sha256"], "capture_sha256": computed["capture_sha256"]},
    }
