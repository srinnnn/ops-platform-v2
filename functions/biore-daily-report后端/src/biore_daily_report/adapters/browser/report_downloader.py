from __future__ import annotations

import hashlib
from datetime import date
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from playwright.sync_api import Frame, Page, expect
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .authentication import LoginContract, require_resource_identity, require_trusted_url


class DownloadStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal[
        "click", "fill", "check", "select", "assert_text", "assert_value",
        "wait_visible", "wait_hidden", "popup",
    ]
    selector: str = Field(min_length=1)
    value: str = ""
    frame_selector: str | None = Field(default=None, min_length=1)


class ReportDownloadContract(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: Literal["I1", "I2", "I3", "I4"]
    url: str
    # Only contracts observed on the real backend may be enabled.
    verified: bool = False
    steps: list[DownloadStep]
    download_selector: str = Field(min_length=1)
    download_frame_selector: str | None = Field(default=None, min_length=1)
    suffix: Literal[".xlsx", ".xls"]
    timeout_ms: int = Field(default=120_000, ge=100, le=600_000)

    @model_validator(mode="after")
    def date_evidence_required(self) -> ReportDownloadContract:
        if self.suffix != (".xls" if self.code == "I2" else ".xlsx"):
            raise ValueError("I2 必须为 XLS，I1/I3/I4 必须为 XLSX")
        if self.code != "I1" and not any(
            step.action == "assert_text" and "{date}" in step.value for step in self.steps
        ):
            raise ValueError("I2/I3/I4 下载必须核对页面实际显示的报告日期")
        return self


class DownloadEvidence(BaseModel):
    code: str
    path: str
    sha256: str
    bytes: int
    report_date: date
    source_host: str


def _scope(
    page: Page, frame_selector: str | None, hosts: set[str], timeout_ms: int,
) -> Page | Frame:
    require_trusted_url(page.url, hosts)
    if frame_selector is None:
        return page
    frame_element = page.locator(frame_selector)
    frame_element.wait_for(state="attached", timeout=timeout_ms)
    element = frame_element.element_handle()
    frame = element.content_frame() if element is not None else None
    if frame is None:
        raise ValueError("下载步骤配置的 iframe 不存在")
    frame.wait_for_load_state("domcontentloaded", timeout=timeout_ms)
    require_trusted_url(frame.url, hosts)
    return frame


def download_report(
    page: Page,
    contract: ReportDownloadContract,
    report_date: date,
    destination: Path,
    trusted_hosts: set[str],
    login_contract: LoginContract | None = None,
) -> DownloadEvidence:
    if not contract.verified:
        raise ValueError(f"{contract.code} 下载定位器尚未经过真实后台验证")
    require_trusted_url(contract.url, trusted_hosts)
    path = destination / f"{contract.code}{contract.suffix}"
    if path.exists():
        raise FileExistsError("下载目标已存在，禁止覆盖原始输入")
    page.goto(contract.url, wait_until="domcontentloaded")
    require_trusted_url(page.url, trusted_hosts)
    if login_contract is not None:
        require_resource_identity(page, login_contract)
    for step in contract.steps:
        scope = _scope(page, step.frame_selector, trusted_hosts, contract.timeout_ms)
        locator = scope.locator(step.selector)
        value = step.value.replace("{date}", report_date.isoformat())
        if step.action == "fill":
            locator.fill(value, timeout=contract.timeout_ms)
        elif step.action == "click":
            locator.click(timeout=contract.timeout_ms)
        elif step.action == "check":
            locator.check(timeout=contract.timeout_ms)
        elif step.action == "select":
            locator.select_option(value, timeout=contract.timeout_ms)
        elif step.action == "assert_text":
            expect(locator).to_have_text(value, timeout=contract.timeout_ms)
        elif step.action == "assert_value":
            expect(locator).to_have_value(value, timeout=contract.timeout_ms)
        elif step.action in {"wait_visible", "wait_hidden"}:
            locator.wait_for(
                state="visible" if step.action == "wait_visible" else "hidden",
                timeout=contract.timeout_ms,
            )
        elif step.action == "popup":
            with page.expect_popup(timeout=contract.timeout_ms) as opened:
                locator.click(timeout=contract.timeout_ms)
            page = opened.value
            page.wait_for_load_state("domcontentloaded", timeout=contract.timeout_ms)
            require_trusted_url(page.url, trusted_hosts)
            if login_contract is not None:
                require_resource_identity(page, login_contract)
    require_trusted_url(page.url, trusted_hosts)
    if login_contract is not None:
        require_resource_identity(page, login_contract)
    scope = _scope(page, contract.download_frame_selector, trusted_hosts, contract.timeout_ms)
    with page.expect_download(timeout=contract.timeout_ms) as pending:
        scope.locator(contract.download_selector).click(timeout=contract.timeout_ms)
    download = pending.value
    if download.failure() is not None:
        raise RuntimeError(f"{contract.code} 后台导出失败")
    if Path(download.suggested_filename).suffix.lower() != contract.suffix:
        raise ValueError(f"{contract.code} 下载类型与输入契约不符")
    destination.mkdir(parents=True, exist_ok=True)
    download.save_as(path)
    size = path.stat().st_size
    if size == 0:
        raise ValueError(f"{contract.code} 下载文件为空，已保留待核查")
    return DownloadEvidence(
        code=contract.code, path=str(path.resolve()), report_date=report_date,
        sha256=hashlib.sha256(path.read_bytes()).hexdigest(), bytes=size,
        source_host=urlsplit(page.url).hostname or "",
    )
