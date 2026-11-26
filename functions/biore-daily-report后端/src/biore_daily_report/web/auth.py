"""Reuse the portal's revocable session; never trust browser-supplied user IDs."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, build_opener
from urllib.request import Request as URLRequest

from fastapi import HTTPException, Request


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(
        self,
        req: URLRequest,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


# Never forward a portal service key or session to a redirect destination.
urlopen = build_opener(_NoRedirect()).open


@dataclass(frozen=True)
class Principal:
    subject: str
    username: str
    csrf_hash: str


@dataclass(frozen=True)
class AuthSettings:
    mode: str = "portal"
    portal_url: str = "http://brand-business-platform:8000"
    service_key: str = ""
    service_name: str = "biore"
    public_origin: str = "http://127.0.0.1:19102"
    login_url: str = "http://127.0.0.1:19104"
    allowed_http_origin: str = ""
    tunnel_username: str = ""
    tunnel_password_hash: str = ""

    @classmethod
    def environment(cls) -> AuthSettings:
        return cls(
            mode=os.getenv("BIORE_AUTH_MODE", "portal"),
            portal_url=os.getenv("BIORE_PORTAL_URL", "http://brand-business-platform:8000"),
            service_key=os.getenv("BIORE_PORTAL_SERVICE_KEY", ""),
            service_name=os.getenv("BIORE_PORTAL_SERVICE_NAME", "biore"),
            public_origin=os.getenv("BIORE_PUBLIC_ORIGIN", "http://127.0.0.1:19102"),
            login_url=os.getenv("BIORE_PORTAL_LOGIN_URL", "http://127.0.0.1:19104"),
            allowed_http_origin=os.getenv("BIORE_ALLOWED_HTTP_ORIGIN", ""),
            tunnel_username=os.getenv("BIORE_TUNNEL_USERNAME", ""),
            tunnel_password_hash=os.getenv("BIORE_TUNNEL_PASSWORD_HASH", ""),
        )


class PortalAuth:
    def __init__(self, settings: AuthSettings) -> None:
        self.settings = settings

    def authenticate(self, request: Request) -> Principal:
        if self.settings.mode == "local":
            if request.client is None or request.client.host not in {
                "127.0.0.1",
                "::1",
                "testclient",
            }:
                raise HTTPException(403, "本地模式只允许回环连接")
            return Principal("local", "本地验证", "")
        if self.settings.mode != "portal" or len(self.settings.service_key) < 32:
            raise HTTPException(503, "中台鉴权未配置，请联系部署人员")
        token = request.cookies.get("portal_auth")
        if not token:
            raise HTTPException(401, "请先登录品牌业务中台")
        query = URLRequest(
            self.settings.portal_url.rstrip("/") + "/internal/auth/session",
            data=json.dumps({"token": token}).encode(),
            headers={
                "Content-Type": "application/json",
                "X-Portal-Service-Key": self.settings.service_key,
            },
            method="POST",
        )
        try:
            with urlopen(query, timeout=5) as response:
                payload = json.loads(response.read(32768))
            expiry = datetime.fromisoformat(payload["expires_at"])
            if (
                payload["issuer"] != "brand-business-platform"
                or payload["service"] != self.settings.service_name
                or expiry <= datetime.now(UTC)
                or not str(payload["subject"])
                or len(payload["csrf_hash"]) != 64
            ):
                raise ValueError("invalid principal")
            return Principal(str(payload["subject"]), payload["username"], payload["csrf_hash"])
        except HTTPError as exc:
            code = 401 if exc.code == 401 else 503
            raise HTTPException(code, "中台登录已失效或身份服务不可用") from None
        except (URLError, TimeoutError, OSError, ValueError, KeyError, TypeError):
            raise HTTPException(503, "中台身份校验不可用") from None

    def verify_write(self, request: Request, principal: Principal) -> None:
        if self.settings.mode == "local":
            # Even local mode refuses cross-site browser writes.
            origin = request.headers.get("origin")
            if origin and origin != self.settings.public_origin:
                raise HTTPException(403, "请求来源不匹配")
            return
        csrf = request.headers.get("x-csrf-token", "")
        digest = hashlib.sha256(csrf.encode()).hexdigest()
        if (
            request.headers.get("origin") != self.settings.public_origin
            or not csrf
            or not hmac.compare_digest(digest, principal.csrf_hash)
        ):
            raise HTTPException(403, "请求来源或安全校验失败，请刷新页面")
