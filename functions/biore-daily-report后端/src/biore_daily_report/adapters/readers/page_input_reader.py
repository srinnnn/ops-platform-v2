from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.worksheet.worksheet import Worksheet

from ...core.models import PageData
from .common import as_date, as_decimal, as_int, normalized_text

METRIC_KEYS = {
    ("P1", "PC端", "访客数"): "pc_uv",
    ("P1", "PC端", "浏览量"): "pc_pv",
    ("P1", "无线端", "访客数"): "wireless_uv",
    ("P1", "无线端", "浏览量"): "wireless_pv",
    ("P1", "所有终端", "访客数"): "all_uv",
    ("P1", "所有终端", "浏览量"): "all_pv",
    ("P1", "PC端", "店铺收藏买家数"): "pc_shop_favorite_buyers",
    ("P1", "无线端", "店铺收藏买家数"): "wireless_shop_favorite_buyers",
    ("P2", "1天", "累计粉丝数"): "total_fans",
    ("P2", "1天", "新增粉丝数"): "new_fans",
    ("P2", "1天", "净增粉丝数"): "net_fans",
    ("P3", "日", "会员规模"): "member_total",
    ("P3", "日", "新增会员人数"): "new_members",
    ("P3", "日", "活跃会员人数"): "active_members",
    ("P3", "日", "会员成交金额"): "member_gmv",
    ("P3", "日", "会员成交人数"): "member_buyers",
    ("P3", "日", "会员客单价"): "member_aov",
    ("P3", "日", "老会员专享券领取数"): "old_coupon_claims",
    ("P3", "日", "老会员专享券引导成交金额"): "old_coupon_gmv",
    ("P3", "日", "新会员专享券领取数"): "new_coupon_claims",
    ("P3", "日", "新会员专享券引导成交金额"): "new_coupon_gmv",
}

TRACE_FIELD_KEYS = {
    "PC访客数": "pc_uv",
    "PC浏览量": "pc_pv",
    "无线访客数": "wireless_uv",
    "无线浏览量": "wireless_pv",
    "PC店铺收藏买家数": "pc_shop_favorite_buyers",
    "无线店铺收藏买家数": "wireless_shop_favorite_buyers",
    "总粉丝数": "total_fans",
    "增加粉丝数": "new_fans",
    "净增粉丝": "net_fans",
    "会员规模": "member_total",
    "新增会员人数": "new_members",
    "活跃会员人数": "active_members",
    "会员成交金额": "member_gmv",
    "会员成交人数": "member_buyers",
    "会员客单价": "member_aov",
}

DECIMAL_PAGE_KEYS = {"member_gmv", "member_aov", "old_coupon_gmv", "new_coupon_gmv"}


def _require_page_values(
    path: Path, report_date: date, values: dict[str, int | Decimal],
) -> PageData:
    required = {
        "pc_uv", "pc_pv", "wireless_uv", "wireless_pv", "total_fans", "new_fans",
        "net_fans", "member_total", "new_members", "active_members", "member_gmv",
        "member_buyers", "member_aov", "old_coupon_claims", "old_coupon_gmv",
        "new_coupon_claims", "new_coupon_gmv",
    }
    missing = sorted(required - values.keys())
    if missing:
        raise ValueError(f"{path.name} 页面数据缺少：{', '.join(missing)}")
    return PageData(report_date=report_date, **values)  # type: ignore[arg-type]


def _read_standard_page_input(
    worksheet: Worksheet, path: Path, report_date: date,
) -> PageData:
    values: dict[str, int | Decimal] = {}
    for excel_row, row in enumerate(
        worksheet.iter_rows(min_row=11, min_col=1, max_col=15, values_only=True), start=11,
    ):
        if row[0] in (None, ""):
            continue
        row_date = as_date(row[0], "统计日", excel_row)
        if row_date != report_date:
            continue
        key = METRIC_KEYS.get((normalized_text(row[1]), normalized_text(row[3]),
                               normalized_text(row[4])))
        if key is None or row[6] in (None, ""):
            continue
        values[key] = (
            as_decimal(row[6], normalized_text(row[4]), excel_row)
            if key in DECIMAL_PAGE_KEYS
            else as_int(row[6], normalized_text(row[4]), excel_row)
        )
    return _require_page_values(path, report_date, values)


def _pair(value: object, field: str, row: int) -> tuple[Decimal, Decimal]:
    parts = [part.strip() for part in normalized_text(value).split("/")]
    if len(parts) != 2:
        raise ValueError(f"第 {row} 行 {field} 必须包含两个以 / 分隔的数值")
    return as_decimal(parts[0], field, row), as_decimal(parts[1], field, row)


def _read_trace_page_input(worksheet: Worksheet, path: Path, report_date: date) -> PageData:
    values: dict[str, int | Decimal] = {}
    for excel_row, row in enumerate(
        worksheet.iter_rows(min_row=6, min_col=1, max_col=8, values_only=True), start=6,
    ):
        if row[0] in (None, "") or as_date(row[2], "日期", excel_row) != report_date:
            continue
        field = normalized_text(row[3])
        raw_value = row[4]
        key = TRACE_FIELD_KEYS.get(field)
        if key is not None:
            values[key] = (
                as_decimal(raw_value, field, excel_row)
                if key in DECIMAL_PAGE_KEYS
                else as_int(raw_value, field, excel_row)
            )
        elif field == "全店去重访客/浏览量":
            all_uv, all_pv = _pair(raw_value, field, excel_row)
            values["all_uv"] = int(all_uv)
            values["all_pv"] = int(all_pv)
        elif field == "老会员券领取/引导成交":
            claims, gmv = _pair(raw_value, field, excel_row)
            values["old_coupon_claims"] = int(claims)
            values["old_coupon_gmv"] = gmv
        elif field == "新会员券领取/引导成交":
            claims, gmv = _pair(raw_value, field, excel_row)
            values["new_coupon_claims"] = int(claims)
            values["new_coupon_gmv"] = gmv
    return _require_page_values(path, report_date, values)


def read_page_input(path: Path, report_date: date) -> PageData:
    if path.suffix.lower() == ".json":
        from .page_json_reader import read_page_json

        return read_page_json(path, report_date)
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        if "页面补录" in workbook.sheetnames:
            return _read_standard_page_input(workbook["页面补录"], path, report_date)
        if "页面证据" in workbook.sheetnames:
            return _read_trace_page_input(workbook["页面证据"], path, report_date)
        raise ValueError(f"{path.name} 缺少 页面补录 或 页面证据 Sheet")
    finally:
        workbook.close()
