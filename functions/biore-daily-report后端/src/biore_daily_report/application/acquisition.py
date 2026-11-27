from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from uuid import uuid4

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..adapters.browser.authentication import Credentials, LoginContract, require_trusted_url
from ..adapters.browser.report_downloader import (
    DownloadEvidence,
    ReportDownloadContract,
    download_report,
)
from ..adapters.browser.session import BrowserAccess, BrowserSession
from ..adapters.readers.child_order_reader import read_child_orders
from ..adapters.readers.core_daily_reader import read_core_daily
from ..adapters.readers.item_rank_reader import read_item_rank
from ..adapters.readers.parent_order_reader import read_parent_orders


class AcquisitionContract(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile_dir: str
    channel: str = "chrome"
    login_url: str
    login: LoginContract
    reports: list[ReportDownloadContract] = Field(min_length=4, max_length=4)

    @model_validator(mode="after")
    def complete_reports(self) -> AcquisitionContract:
        if {item.code for item in self.reports} != {"I1", "I2", "I3", "I4"}:
            raise ValueError("采集契约必须包含且只包含 I1–I4 各一项")
        return self


@dataclass(frozen=True)
class AcquisitionResult:
    input_dir: Path
    manifest_path: Path
    browser_access: BrowserAccess


def acquire_reports(
    report_date: date,
    config_path: Path,
    output_root: Path,
    credentials: Callable[[], Credentials] = Credentials.from_environment,
) -> AcquisitionResult:
    """Independent acquisition; no SKU, category or Excel report calculations."""
    raw = config_path.read_bytes()
    contract = AcquisitionContract.model_validate(yaml.safe_load(raw))
    if any(not report.verified for report in contract.reports):
        raise ValueError("四类下载契约尚未全部通过真实后台定位验证，未启动下载")
    require_trusted_url(
        contract.login_url, contract.login.target_hosts | contract.login.login_hosts
    )
    for report in contract.reports:
        require_trusted_url(report.url, contract.login.target_hosts)
    directory = output_root / report_date.isoformat() / uuid4().hex
    directory.mkdir(parents=True, exist_ok=False)
    evidence: list[DownloadEvidence] = []
    manifest: dict[str, object] = {
        "status": "failed", "report_date": report_date.isoformat(),
        "config_sha256": hashlib.sha256(raw).hexdigest(),
        "files": [], "input_validation": "not_run",
        "stage": "login",
    }
    try:
        with BrowserSession(
            profile_dir=contract.profile_dir, channel=contract.channel,
            login_contract=contract.login, credentials=credentials, accept_downloads=True,
            login_entry_url=contract.login_url,
        ) as session:
            page = session.navigate_authenticated(contract.login_url)
            for report in contract.reports:
                manifest["stage"] = "download"
                manifest["current_report"] = report.code
                evidence.append(download_report(
                    page, report, report_date, directory, contract.login.target_hosts,
                    login_contract=contract.login,
                ))
        manifest["stage"] = "validate_inputs"
        paths = {item.code: Path(item.path) for item in evidence}
        # Reuse authoritative input readers; a dated URL/filename isn't date proof.
        read_core_daily(paths["I1"], report_date)
        read_item_rank(paths["I2"], report_date)
        read_child_orders(paths["I3"], report_date)
        read_parent_orders(paths["I4"], report_date)
        manifest["input_validation"] = "passed"
        manifest["status"] = "downloaded_and_date_validated"
        manifest["stage"] = "finished"
        return AcquisitionResult(
            input_dir=directory, manifest_path=directory / "acquisition_manifest.json",
            browser_access=BrowserAccess(
                profile_dir=contract.profile_dir, channel=contract.channel,
                login_entry_url=contract.login_url, login_contract=contract.login,
                credentials=credentials,
            ),
        )
    except Exception as exc:
        # Never persist exception messages/tracebacks containing browser fill values.
        manifest["failure_type"] = type(exc).__name__
        raise RuntimeError("采集失败；已保留下载文件及脱敏审计，未进入日报生成") from None
    finally:
        manifest["files"] = [item.model_dump(mode="json") for item in evidence]
        (directory / "acquisition_manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
