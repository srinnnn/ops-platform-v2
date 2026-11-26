from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from playwright.sync_api import Page

from ...core.models import PageSnapshot
from .metric_extractor import extract_metric
from .session import save_page_evidence, try_click_text


def dated_url(url: str, report_date: date, date_type: str = "day") -> str:
    parts = urlsplit(url)
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    text = report_date.isoformat()
    query.update({"dateRange": f"{text}|{text}", "dateType": date_type})
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))


def select_device(page: Page, device: str) -> None:
    if try_click_text(page, device):
        page.wait_for_timeout(1200)
        return
    for current in ("所有终端", "PC端", "无线端"):
        if try_click_text(page, current):
            page.wait_for_timeout(300)
            if try_click_text(page, device):
                page.wait_for_timeout(1200)
                return
    raise ValueError(f"流量看板无法切换设备：{device}")


def collect_traffic(
    page: Page,
    report_date: date,
    base_url: str,
    evidence_dir: Path,
    uv_label: str = "访客数",
    pv_label: str = "浏览量",
) -> tuple[dict[str, int], PageSnapshot]:
    page.goto(dated_url(base_url, report_date), wait_until="domcontentloaded")
    page.wait_for_timeout(1500)
    values: dict[str, Decimal | int | str] = {}
    for key, device in (("pc", "PC端"), ("wireless", "无线端")):
        select_device(page, device)
        values[f"{key}_uv"] = int(extract_metric(page, uv_label))
        values[f"{key}_pv"] = int(extract_metric(page, pv_label))
    screenshot, html = save_page_evidence(page, evidence_dir, "P1_traffic")
    snapshot = PageSnapshot(
        report_date=report_date,
        collected_at=datetime.now().astimezone(),
        page_code="P1",
        url=page.url,
        values=values,
        screenshot=screenshot,
        html_snapshot=html,
    )
    return {key: int(value) for key, value in values.items()}, snapshot
