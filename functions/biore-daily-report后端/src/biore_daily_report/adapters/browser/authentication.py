from __future__ import annotations

import os
from collections.abc import Callable
from urllib.parse import urlsplit

from playwright.sync_api import Frame, Locator, Page
from pydantic import BaseModel, ConfigDict, Field, SecretStr


class AuthenticationError(RuntimeError):
    """Public errors deliberately contain no browser exception or credentials."""


class Credentials(BaseModel):
    model_config = ConfigDict(frozen=True)
    username: SecretStr
    password: SecretStr

    @classmethod
    def from_environment(cls) -> Credentials:
        username = os.environ.get("BIORE_LOGIN_USERNAME", "")
        password = os.environ.get("BIORE_LOGIN_PASSWORD", "")
        if not username or not password:
            raise AuthenticationError("请在本机设置登录环境变量或使用隐藏输入，不要发送密码到聊天")
        return cls(username=SecretStr(username), password=SecretStr(password))


class LoginContract(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target_hosts: set[str] = Field(min_length=1)
    login_hosts: set[str] = Field(min_length=1)
    frame_name: str | None = Field(default=None, pattern=r"^[\w-]+$")
    username_selector: str = Field(min_length=1)
    password_selector: str = Field(min_length=1)
    submit_selector: str = Field(min_length=1)
    ready_selector: str = Field(min_length=1)
    # Login-success markup may differ from each report backend's store marker.
    resource_ready_selectors: dict[str, str] = Field(default_factory=dict)
    password_mode_selector: str | None = None
    timeout_ms: int = Field(default=30_000, ge=100, le=120_000)
    verification_timeout_ms: int = Field(default=300_000, ge=100, le=600_000)


def require_trusted_url(url: str, hosts: set[str]) -> None:
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.hostname not in hosts or parsed.username:
        raise AuthenticationError("登录/采集页面不在配置的 HTTPS 域名白名单内，已停止操作")


def _visible(locator: Locator) -> bool:
    return locator.count() == 1 and locator.is_visible()


def _iframe_selector(contract: LoginContract) -> str:
    # Real login frames may expose an id only, independently of Frame.name.
    return f'iframe[name="{contract.frame_name}"], iframe[id="{contract.frame_name}"]'


def authenticated(page: Page, contract: LoginContract) -> bool:
    if urlsplit(page.url).hostname not in contract.target_hosts:
        return False
    if contract.frame_name and page.locator(_iframe_selector(contract)).count() and page.locator(
        _iframe_selector(contract)
    ).is_visible():
        return False
    return _visible(page.locator(contract.ready_selector))


def require_resource_identity(page: Page, contract: LoginContract) -> None:
    require_trusted_url(page.url, contract.target_hosts)
    host = urlsplit(page.url).hostname or ""
    selector = contract.resource_ready_selectors.get(host)
    if not selector:
        raise AuthenticationError("目标报表后台缺少已核实的店铺身份定位器，已停止采集")
    try:
        page.locator(selector).wait_for(state="visible", timeout=contract.timeout_ms)
        if not _visible(page.locator(selector)):
            raise AuthenticationError("目标后台店铺身份标识不唯一，已停止采集")
        if contract.frame_name and page.locator(_iframe_selector(contract)).count():
            page.locator(_iframe_selector(contract)).wait_for(
                state="hidden", timeout=contract.timeout_ms
            )
    except AuthenticationError:
        raise
    except Exception:
        raise AuthenticationError("目标后台身份/权限校验失败，未重新提交密码") from None


def _login_frame(page: Page, contract: LoginContract) -> Page | Frame:
    require_trusted_url(page.url, contract.target_hosts | contract.login_hosts)
    if contract.frame_name is None:
        require_trusted_url(page.url, contract.login_hosts)
        return page
    element = page.locator(_iframe_selector(contract)).element_handle()
    frame = element.content_frame() if element is not None else None
    if frame is None:
        raise AuthenticationError("未找到已配置的登录框架；需要核实后台页面结构")
    require_trusted_url(frame.url, contract.login_hosts)
    return frame


def authenticate(
    page: Page, contract: LoginContract, credentials: Callable[[], Credentials]
) -> None:
    """One credential submission; CAPTCHA/SMS remains manual, never retried blindly."""
    require_trusted_url(page.url, contract.target_hosts | contract.login_hosts)
    if authenticated(page, contract):
        return
    try:
        if contract.frame_name:
            page.locator(_iframe_selector(contract)).wait_for(
                state="visible", timeout=contract.timeout_ms
            )
        scope = _login_frame(page, contract)
        if contract.password_mode_selector:
            mode = scope.locator(contract.password_mode_selector)
            if _visible(mode):
                mode.click(timeout=contract.timeout_ms)
        username = scope.locator(contract.username_selector)
        password = scope.locator(contract.password_selector)
        username.wait_for(state="visible", timeout=contract.timeout_ms)
        password.wait_for(state="visible", timeout=contract.timeout_ms)
        secret = credentials()
        if not secret.username.get_secret_value() or not secret.password.get_secret_value():
            raise AuthenticationError("账号或密码为空，未提交登录")
        # Recheck immediately before sending secrets: redirects must not receive them.
        scope = _login_frame(page, contract)
        scope.locator(contract.username_selector).fill(secret.username.get_secret_value())
        scope.locator(contract.password_selector).fill(secret.password.get_secret_value())
        scope.locator(contract.submit_selector).click(timeout=contract.timeout_ms)
        # This wait leaves the visible browser available for human verification.
        page.locator(contract.ready_selector).wait_for(
            state="visible", timeout=contract.verification_timeout_ms
        )
        require_trusted_url(page.url, contract.target_hosts)
        if contract.frame_name:
            page.locator(_iframe_selector(contract)).wait_for(
                state="hidden", timeout=contract.verification_timeout_ms
            )
    except AuthenticationError:
        raise
    except Exception:
        # Playwright call logs may contain fill values. Do not forward/chainsave them.
        raise AuthenticationError(
            "登录未完成，请检查账号权限或手工完成验证码；未自动重试"
        ) from None
