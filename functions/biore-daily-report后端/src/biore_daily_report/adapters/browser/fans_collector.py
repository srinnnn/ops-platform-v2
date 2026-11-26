from __future__ import annotations

from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

from playwright.sync_api import Page

from ...core.models import PageSnapshot
from .metric_extractor import extract_metric
from .session import save_page_evidence
from .traffic_collector import dated_url


def _fans_for_date(page: Page, url: str, target: date) -> tuple[int, int]:
    page.goto(dated_url(url, target, "recent1"), wait_until="domcontentloaded")
    page.wait_for_timeout(1200)
    total = int(extract_metric(page, "累计粉丝数"))
    added = int(extract_metric(page, "新增粉丝数"))
    return total, added


def collect_fans(
    page: Page, report_date: date, legacy_url: str, evidence_dir: Path
) -> tuple[dict[str, int], PageSnapshot]:
    total, added = _fans_for_date(page, legacy_url, report_date)
    previous_total, _ = _fans_for_date(page, legacy_url, report_date - timedelta(days=1))
    page.goto(dated_url(legacy_url, report_date, "recent1"), wait_until="domcontentloaded")
    page.wait_for_timeout(800)
    values: dict[str, Decimal | int | str] = {
        "total_fans": total,
        "new_fans": added,
        "net_fans": total - previous_total,
    }
    screenshot, html = save_page_evidence(page, evidence_dir, "P2_fans")
    snapshot = PageSnapshot(
        report_date=report_date,
        collected_at=datetime.now().astimezone(),
        page_code="P2",
        url=page.url,
        values=values,
        screenshot=screenshot,
        html_snapshot=html,
    )
    return {key: int(value) for key, value in values.items()}, snapshot
