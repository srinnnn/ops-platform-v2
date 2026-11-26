from __future__ import annotations

import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from types import TracebackType
from typing import Any, Self

from playwright.sync_api import BrowserContext, Page, Playwright, sync_playwright

from .authentication import (
    Credentials,
    LoginContract,
    authenticate,
    require_resource_identity,
    require_trusted_url,
)


@dataclass(frozen=True)
class BrowserAccess:
    profile_dir: str
    channel: str
    login_entry_url: str
    login_contract: LoginContract
    credentials: Callable[[], Credentials] = Credentials.from_environment


class BrowserAuthenticationError(RuntimeError):
    pass


class BrowserSession:
    def __init__(
        self,
        profile_dir: str,
        channel: str = "chrome",
        headless: bool = False,
        timeout_ms: int = 30_000,
        login_contract: LoginContract | None = None,
        credentials: Callable[[], Credentials] = Credentials.from_environment,
        accept_downloads: bool = False,
        login_entry_url: str | None = None,
    ) -> None:
        expanded = os.path.expandvars(profile_dir)
        self.profile_dir = Path(expanded)
        self.channel = channel
        self.headless = headless
        self.timeout_ms = timeout_ms
        self.login_contract = login_contract
        self.credentials = credentials
        self.accept_downloads = accept_downloads
        self.login_entry_url = login_entry_url
        self._login_completed = False
        self.playwright: Playwright | None = None
        self.context: BrowserContext | None = None
        self.page: Page | None = None

    def __enter__(self) -> Self:
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self.playwright = sync_playwright().start()
        self.context = self.playwright.chromium.launch_persistent_context(
            user_data_dir=str(self.profile_dir),
            channel=self.channel,
            headless=self.headless,
            accept_downloads=self.accept_downloads,
        )
        self.context.set_default_timeout(self.timeout_ms)
        self.page = self.context.pages[0] if self.context.pages else self.context.new_page()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if self.context is not None:
            self.context.close()
        if self.playwright is not None:
            self.playwright.stop()

    def require_page(self) -> Page:
        if self.page is None:
            raise RuntimeError("浏览器会话尚未启动")
        return self.page

    def navigate_authenticated(self, url: str, login_timeout_seconds: int = 300) -> Page:
        page = self.require_page()
        if self.login_contract is not None:
            entry = self.login_entry_url or url
            require_trusted_url(
                url, self.login_contract.target_hosts | self.login_contract.login_hosts
            )
            if not self._login_completed:
                require_trusted_url(
                    entry, self.login_contract.target_hosts | self.login_contract.login_hosts
                )
                page.goto(entry, wait_until="domcontentloaded")
                authenticate(page, self.login_contract, self.credentials)
                self._login_completed = True
                if url == entry:
                    return page
            page.goto(url, wait_until="domcontentloaded")
            require_resource_identity(page, self.login_contract)
            return page
        page.goto(url, wait_until="domcontentloaded")
        if "login" not in page.url.lower():
            return page
        deadline = time.monotonic() + login_timeout_seconds
        while time.monotonic() < deadline:
            page.wait_for_timeout(1000)
            if "login" not in page.url.lower() and "sycm.taobao.com" in page.url:
                return page
        raise BrowserAuthenticationError("专用 Chrome 登录超时；请在已打开窗口完成登录和验证后重试")


def save_page_evidence(page: Page, output_dir: Path, code: str) -> tuple[str, str]:
    output_dir.mkdir(parents=True, exist_ok=True)
    screenshot = output_dir / f"{code}.png"
    html = output_dir / f"{code}.html"
    page.screenshot(path=str(screenshot), full_page=True)
    html.write_text(page.content(), encoding="utf-8")
    return str(screenshot), str(html)


def snapshot_text(page: Page) -> str:
    return str(page.locator("body").inner_text())


def try_click_text(page: Page, text: str) -> bool:
    locator = page.get_by_text(text, exact=True)
    for index in range(locator.count()):
        candidate = locator.nth(index)
        if candidate.is_visible():
            candidate.click()
            return True
    return False


def page_metadata(page: Page) -> dict[str, Any]:
    return {"url": page.url, "title": page.title()}
