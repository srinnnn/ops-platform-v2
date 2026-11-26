from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

from playwright.sync_api import Page

from ...core.models import PageSnapshot
from .metric_extractor import extract_metric
from .session import save_page_evidence
from .traffic_collector import dated_url

METRICS = {
    "member_total": "会员规模",
    "new_members": "新增会员人数",
    "active_members": "活跃会员人数",
    "member_gmv": "会员成交金额",
    "member_buyers": "会员成交人数",
    "member_aov": "会员客单价",
    "old_coupon_claims": "老会员专享券领取数",
    "old_coupon_gmv": "老会员专享券引导成交金额",
    "new_coupon_claims": "新会员专享券领取数",
    "new_coupon_gmv": "新会员专享券引导成交金额",
}


def collect_members(
    page: Page, report_date: date, legacy_url: str, evidence_dir: Path
) -> tuple[dict[str, int | str], PageSnapshot]:
    page.goto(dated_url(legacy_url, report_date), wait_until="domcontentloaded")
    page.wait_for_timeout(1500)
    raw = {key: extract_metric(page, label) for key, label in METRICS.items()}
    values: dict[str, Decimal | int | str] = {}
    decimal_keys = {"member_gmv", "member_aov", "old_coupon_gmv", "new_coupon_gmv"}
    for key, value in raw.items():
        values[key] = str(value) if key in decimal_keys else int(value)
    screenshot, html = save_page_evidence(page, evidence_dir, "P3_member")
    snapshot = PageSnapshot(
        report_date=report_date,
        collected_at=datetime.now().astimezone(),
        page_code="P3",
        url=page.url,
        values=values,
        screenshot=screenshot,
        html_snapshot=html,
    )
    return {
        key: int(value) if isinstance(value, int) else str(value) for key, value in values.items()
    }, snapshot
