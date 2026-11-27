from __future__ import annotations

import json
from datetime import date
from decimal import Decimal
from pathlib import Path

import yaml

from ...core.models import PageData
from .authentication import Credentials, LoginContract
from .fans_collector import collect_fans
from .member_collector import collect_members
from .session import BrowserAccess, BrowserSession
from .traffic_collector import collect_traffic


def collect_page_data(
    report_date: date,
    config_path: Path,
    evidence_dir: Path,
    browser_access: BrowserAccess | None = None,
) -> PageData:
    config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    browser = config["browser"]
    with BrowserSession(
        profile_dir=browser_access.profile_dir if browser_access else browser["profile_dir"],
        channel=browser_access.channel if browser_access else browser["channel"],
        headless=browser["headless"],
        timeout_ms=int(browser["timeout_ms"]),
        login_contract=browser_access.login_contract
        if browser_access
        else (LoginContract.model_validate(config["login"]) if config.get("login") else None),
        credentials=browser_access.credentials if browser_access else Credentials.from_environment,
        login_entry_url=browser_access.login_entry_url if browser_access else None,
    ) as session:
        page = session.navigate_authenticated(config["p1_traffic"]["url"])
        traffic, p1 = collect_traffic(
            page,
            report_date,
            config["p1_traffic"]["url"],
            evidence_dir,
            config["p1_traffic"]["metrics"]["uv"],
            config["p1_traffic"]["metrics"]["pv"],
        )
        fans, p2 = collect_fans(page, report_date, config["p2_fans"]["legacy_url"], evidence_dir)
        members, p3 = collect_members(
            page, report_date, config["p3_member"]["legacy_url"], evidence_dir
        )
    data = PageData.model_validate(
        dict(
            report_date=report_date,
            **traffic,
            **fans,
            member_total=int(members["member_total"]),
            new_members=int(members["new_members"]),
            active_members=int(members["active_members"]),
            member_gmv=Decimal(str(members["member_gmv"])),
            member_buyers=int(members["member_buyers"]),
            member_aov=Decimal(str(members["member_aov"])),
            old_coupon_claims=int(members["old_coupon_claims"]),
            old_coupon_gmv=Decimal(str(members["old_coupon_gmv"])),
            new_coupon_claims=int(members["new_coupon_claims"]),
            new_coupon_gmv=Decimal(str(members["new_coupon_gmv"])),
            snapshots=[p1, p2, p3],
        )
    )
    evidence_dir.mkdir(parents=True, exist_ok=True)
    (evidence_dir / "pages.json").write_text(
        json.dumps(data.model_dump(mode="json"), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return data
