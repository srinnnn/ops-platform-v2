"""Run the migrated report engine on one brand's immutable file inputs."""

from dataclasses import replace

from .contract import ReportInput
from .daily_inputs import read_daily_traffic
from .daily_report import (PriceSheetSelection, calculate_daily_metrics, default_comparison_date,
                           read_daily_gender_tags, read_daily_price_tags, render_daily_report)
from .daily_trade import read_daily_orders, read_daily_refunds, validate_refund_as_of
from ..domain import ReviewError


def calculate_period(brand, day, period, files, include_rprl, refund_store_code):
    if not period.traffic or not period.orders:
        raise ReviewError("请上传流量表和订单表")
    period.check_cutoff()
    matching_traffic = []
    for item in period.traffic:
        traffic = read_daily_traffic(files[item.slot], brand, item.sheet_name)
        matching_traffic.extend((traffic, row) for row in traffic.rows if row.report_date == day)
    if not matching_traffic:
        raise ReviewError("所选流量文件不含报数日期")
    traffic, row = matching_traffic[0]
    if any(candidate != row for _, candidate in matching_traffic):
        raise ReviewError("同品牌报数日期流量冲突")
    traffic = replace(traffic, rows=(row,), duplicate_rows=len(matching_traffic) - 1)
    orders = read_daily_orders(files[period.orders], brand, day)
    cohort = {line.order_id for line in orders.lines}
    refunds = []
    for slot in period.refunds:
        refund = read_daily_refunds(files[slot], brand, refund_store_code)
        refund = replace(refund, lines=tuple(line for line in refund.lines if line.order_id in cohort))
        refunds.append(validate_refund_as_of(refund, period.refund_exported_at))

    codes = tuple(sorted({line.spu_code for line in orders.lines if line.report_eligible}))
    selections = tuple(PriceSheetSelection(files[item.slot], item.sheet_name, item.period_year,
                                           item.column_mapping) for item in period.prices)
    tags = (read_daily_price_tags(selections, brand, day, codes) if include_rprl
            else read_daily_gender_tags(selections, brand, codes))
    return calculate_daily_metrics(
        orders, tuple(refunds), traffic, tags, include_rprl=include_rprl,
        confirmed_genders=period.confirmed_genders, cancellation_data_available=bool(period.refunds),
    )


def calculate_report(brand: str, inputs: ReportInput, files: dict, refund_store_code: str):
    day = inputs.report_date
    comparison = inputs.comparison_date or default_comparison_date(day)
    if not inputs.current.refunds:
        raise ReviewError("本期无取消时仍须提供带表头的空退款导出")
    current = calculate_period(brand, day, inputs.current, files, inputs.include_rprl, refund_store_code)
    prior = None
    error = None
    if inputs.prior is None:
        error = "未提供同期文件"
    else:
        try:
            prior = calculate_period(brand, comparison, inputs.prior, files, inputs.include_rprl, refund_store_code)
        except ReviewError as exc:
            error = f"同期文件校验失败，{exc}"
    return {
        "state": "COMPLETED" if prior is not None else "PARTIAL",
        "comparison_date": comparison.isoformat(),
        "results": {"current": current.to_dict(), "prior": prior.to_dict() if prior else None},
        "prior_error": error,
        "report_text": render_daily_report(day, comparison, current, prior),
    }
