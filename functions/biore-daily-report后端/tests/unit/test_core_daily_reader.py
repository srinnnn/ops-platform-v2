from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest
from openpyxl import Workbook, load_workbook

from biore_daily_report.adapters.excel.workbook_writer import _write_store_source
from biore_daily_report.adapters.readers.core_daily_reader import read_core_daily
from biore_daily_report.core.models import PageData


@pytest.mark.parametrize("formatted", [True, False])
def test_i1_typed_source_survives_xlsx_roundtrip(tmp_path: Path, formatted: bool) -> None:
    day = date(2035, 1, 8)
    headers = [
        "统计日期", "店铺名称", "访客数", "浏览量", "支付金额", "支付买家数",
        "支付子订单数", "支付件数", "支付父订单数", "跳失率", "下单金额", "UV价值",
    ]
    raw_date = day.isoformat() if formatted else day
    raw_amount = "12,345.67" if formatted else 12345.67
    source = Workbook()
    sheet = source.active
    assert sheet is not None
    sheet.title = "data"
    sheet.append(headers)
    sheet.append([
        raw_date, "合成测试店", "1,234" if formatted else 1234, 2468,
        raw_amount, 101, 102, 103, 101, "12.50%" if formatted else 0.125,
        None, "0" if formatted else 0,
    ])
    input_path = tmp_path / "source.xlsx"
    source.save(input_path)
    original_bytes = input_path.read_bytes()
    core = read_core_daily(input_path, day)
    assert core.raw_fields["支付金额"] == raw_amount
    assert core.normalized_fields["统计日期"] == day
    assert core.normalized_fields["访客数"] == Decimal("1234")
    assert core.normalized_fields["跳失率"] == Decimal("0.125")
    assert core.normalized_fields["下单金额"] is None
    assert core.normalized_fields["UV价值"] == 0
    pages = PageData(
        report_date=day, pc_uv=234, pc_pv=468, wireless_uv=1000, wireless_pv=2000,
        total_fans=1, new_fans=0, net_fans=0, member_total=1, new_members=0,
        active_members=0, member_gmv=Decimal("0"), member_buyers=0,
        member_aov=Decimal("0"), old_coupon_claims=0, old_coupon_gmv=Decimal("0"),
        new_coupon_claims=0, new_coupon_gmv=Decimal("0"),
        pc_shop_favorite_buyers=0, wireless_shop_favorite_buyers=12,
    )
    destination = Workbook()
    store = destination.active
    assert store is not None
    store.title = "数据源-店铺"
    store.append([
        *headers, "PC端访客数", "PC端浏览量", "无线端访客数", "无线端浏览量",
        "PC端店铺收藏买家数", "无线端店铺收藏买家数",
    ])
    assert _write_store_source(destination, day, core, pages) == 2
    output_path = tmp_path / "destination.xlsx"
    destination.save(output_path)
    saved = load_workbook(output_path)
    try:
        result = saved["数据源-店铺"]
        assert result["A2"].value.date() == day
        assert result["A2"].data_type == "d"
        assert result["C2"].value == 1234
        assert result["E2"].value == 12345.67
        assert result["J2"].value == 0.125
        assert all(result[cell].data_type == "n" for cell in ["C2", "E2", "J2"])
        assert result["K2"].value is None
        assert result["L2"].value == 0
        assert result["Q2"].value == 0
        assert result["R2"].value == 12
    finally:
        saved.close()
    assert input_path.read_bytes() == original_bytes
