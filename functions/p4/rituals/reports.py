"""Human and machine readable views of the same frozen server result."""

import csv
from datetime import datetime, timedelta, timezone
from html import escape
from io import BytesIO, StringIO
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from ..core_files import canonical


_CHANNELS = {"mini_program": "小程序", "wechat_shop": "微信小店"}
_STATUS = {"PASS": "一致", "FAIL": "价格不一致", "INCOMPLETE": "待处理", "NOT_LIVE": "未上架"}
_REASONS = {
    "NOT_FOUND": "未找到该款号", "NOT_LIVE": "没有在售 SKU", "SKU_FIELDS_INCOMPLETE": "SKU 字段或价格缺失",
    "CATALOGUE_INCOMPLETE": "商品目录不完整", "CHANNEL_NOT_READ": "渠道未读取",
    "SHOP_IDENTITY_UNVERIFIED": "店铺身份未确认", "CODE_SCOPE_NOT_READ": "款号查询不完整",
    "CAPTURE_EXPIRED": "采集时间超出范围", "DUPLICATE_SKU_EVIDENCE": "SKU 证据重复",
}
_HEADERS = ("款号", "商品名称", "规格", "标准价（元）", "渠道", "店铺", "店铺 ID", "商品 ID", "SKU ID",
            "渠道商品名称", "实际价（元）", "差额（元）", "SKU 结论", "渠道结论", "待处理原因")


def _yuan(minor):
    if minor is None:
        return ""
    whole, fraction = divmod(abs(minor), 100)
    return f"{'-' if minor < 0 else ''}{whole}.{fraction:02d}"


def _lines(result):
    for row in result["rows"]:
        for channel, detail in row["channels"].items():
            for sku in detail["matches"] or [{}]:
                yield (
                    row["code"], row["name"], row.get("specification", ""), _yuan(row["price_minor"]),
                    _CHANNELS[channel], detail.get("shop_name", ""), detail["shop_id"],
                    sku.get("product_id", ""), sku.get("sku_id", ""), sku.get("product_title", ""),
                    _yuan(sku.get("price_minor")), _yuan(sku.get("difference_minor")),
                    _STATUS[sku["status"]] if sku else "", _STATUS[detail["status"]],
                    "、".join(_REASONS.get(code, code) for code in detail["reasons"]),
                )


def _cell(value):
    value = str(value)
    return "'" + value if value.startswith(("=", "+", "-", "@", "\t", "\r", "\n")) else value


def render_rituals_reports(
    batch_id: str, run_id: str, standard_id: str, at: float, result: dict,
) -> tuple[bytes, bytes]:
    stream = StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(_HEADERS)
    body = []
    for line in _lines(result):
        writer.writerow(map(_cell, line))
        body.append("<tr>" + "".join(f"<td>{escape(str(cell))}</td>" for cell in line) + "</tr>")
    timestamp = datetime.fromtimestamp(at, timezone(timedelta(hours=8))).isoformat(timespec="seconds")
    headers = "".join(f"<th>{escape(label)}</th>" for label in _HEADERS)
    counts = result["counts"]
    summary = " · ".join(f"{label} {int(counts[key])} 款" for key, label in _STATUS.items() if key in counts)
    html = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Rituals 上新价格核验报告</title>
<style>
body{{font:14px/1.6 system-ui,sans-serif;color:#243242;margin:2em}}
table{{border-collapse:collapse;width:100%}}
th,td{{border:1px solid #ccd4db;padding:.5em;text-align:left}}
th{{background:#edf2f5;white-space:nowrap}}
tr{{break-inside:avoid}}p{{overflow-wrap:anywhere}}
</style></head><body>
<h1>Rituals 上新价格核验报告</h1>
<p>批次 {escape(batch_id)} · 结论 {_STATUS[result["status"]]} · 核验时间 {timestamp}</p>
<p>核验编号 {escape(run_id)}<br>标准版本 {escape(standard_id)}</p>
<p>{summary}</p>
<table><thead><tr>{headers}</tr></thead><tbody>{''.join(body)}</tbody></table>
</body></html>"""
    return html.encode("utf-8"), stream.getvalue().encode("utf-8-sig")


def build_audit_zip(batch_id: str, run_id: str, standard_id: str, at: float, result: dict) -> bytes:
    html, csv_bytes = render_rituals_reports(batch_id, run_id, standard_id, at, result)
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        # A lost upload receipt must be recoverable with byte-identical content.
        for name, content in (("review-report.html", html), ("review-report.csv", csv_bytes),
                              ("review-result.json", canonical(result))):
            archive.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)
    return stream.getvalue()
