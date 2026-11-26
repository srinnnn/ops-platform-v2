"""Run the migrated report engine on one brand's immutable file inputs."""

from dataclasses import replace

from .contract import ReportInput
from .engine.daily_inputs import read_daily_traffic
from .engine.daily_report import (PriceSheetSelection, calculate_daily_metrics, default_comparison_date,
                                  read_daily_gender_tags, read_daily_price_tags, render_daily_report)
from .engine.daily_trade import read_daily_orders, read_daily_refunds, validate_refund_as_of
from .engine.domain import ReviewError


def calculate_period(brand, day, period, paths, include_rprl, refund_store_code):
    matching_traffic = []
    for item in period.traffic:
        path = paths[item.slot]
        traffic = read_daily_traffic(path, brand, item.sheet_name, source_file_name=path.name)
        matching_traffic.extend((traffic, row) for row in traffic.rows if row.report_date == day)
    if not matching_traffic:
        raise ReviewError("所选流量文件不含报数日期")
    traffic, row = matching_traffic[0]
    if any(candidate != row for _, candidate in matching_traffic):
        raise ReviewError("同品牌报数日期流量冲突")
    traffic = replace(traffic, rows=(row,), duplicate_rows=len(matching_traffic) - 1)
    orders = read_daily_orders(paths[period.orders], brand, day)
    cohort = {line.order_id for line in orders.lines}
    refunds = []
    for slot in period.refunds:
        refund = read_daily_refunds(paths[slot], brand, refund_store_code)
        refund = replace(refund, lines=tuple(line for line in refund.lines if line.order_id in cohort))
        refunds.append(validate_refund_as_of(refund, period.refund_exported_at))

    codes = tuple(sorted({line.spu_code for line in orders.lines if line.report_eligible}))
    selections = tuple(PriceSheetSelection(paths[item.slot], item.sheet_name, item.period_year,
                                           item.column_mapping) for item in period.prices)
    tags = (read_daily_price_tags(selections, brand, day, codes) if include_rprl
            else read_daily_gender_tags(selections, brand, codes))
    return calculate_daily_metrics(
        orders, tuple(refunds), traffic, tags, include_rprl=include_rprl,
        confirmed_genders=period.confirmed_genders, cancellation_data_available=bool(period.refunds),
    )


def calculate_report(brand: str, inputs: ReportInput, paths: dict, refund_store_code: str):
    day = inputs.report_date
    comparison = inputs.comparison_date or default_comparison_date(day)
    current = calculate_period(brand, day, inputs.current, paths, inputs.include_rprl, refund_store_code)
    prior = None
    error = None
    if inputs.prior is None:
        error = "未提供同期文件"
    else:
        try:
            prior = calculate_period(brand, comparison, inputs.prior, paths, inputs.include_rprl, refund_store_code)
        except ReviewError:
            error = "同期文件校验失败，请核对日期、店铺和字段后重新提交"
    return {
        "state": "COMPLETED" if prior is not None else "PARTIAL",
        "comparison_date": comparison.isoformat(),
        "results": {"current": current.to_dict(), "prior": prior.to_dict() if prior else None},
        "prior_error": error,
        "report_text": render_daily_report(day, comparison, {brand: (current, prior)}),
    }
