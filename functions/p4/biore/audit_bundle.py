"""Reproducible audit bytes for retries of the same Core operation."""
import csv
from io import BytesIO, StringIO
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

from ..core_files import canonical
from .domain import LABELS


def _safe(value):
    text = "" if value is None else str(value)
    return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) else text


def _actual(row):
    value = row.get("actual")
    if isinstance(value, list):
        return "、".join(value)
    if isinstance(value, dict):
        names = "、".join(g["name"] for g in value.get("gifts", []))
        return f'{value["activity_code"]} 满额门槛 {value.get("threshold", "待核对")}，赠品 {names or "待核对"}'
    return value


def build_bundle(task, capture, results, summary):
    context = {k: task[k] for k in (
        "brand_id", "application_id", "execution_contract", "task_id", "employee_id", "plan",
        "original_file", "capture_sha256", "received_at",
    )}
    context["summary"] = summary
    table = StringIO(newline="")
    writer = csv.writer(table)
    writer.writerow(["核验项", "商品ID", "SKU", "类别", "结论", "标准", "实际", "预警", "说明"])
    statuses = {"PASS": "通过", "FAIL": "异常", "UNKNOWN": "待确认", "NOT_APPLICABLE": "不适用"}
    colors = {"RED": "红", "YELLOW": "黄", "GREEN": "绿", "GRAY": "灰"}
    for row in results:
        writer.writerow(map(_safe, [
            row["result_id"], row.get("item_id"), row.get("sku_id"), LABELS[row["category"]],
            statuses[row["status"]], row.get("standard", {}).get("raw", row.get("expected")),
            _actual(row), colors.get(row.get("color")), row["reason"],
        ]))
    buffer = BytesIO()
    with ZipFile(buffer, "w") as archive:
        for name, content in (
            ("audit-summary.csv", table.getvalue().encode("utf-8-sig")),
            ("audit-context.json", canonical(context)),
            ("capture.json", canonical(capture)),
            ("results.json", canonical(results)),
        ):
            archive.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)
    return buffer.getvalue()
