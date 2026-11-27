"""独立隧道验收身份：密码登录、服务端会话、CSRF及退出撤销。"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import threading
import time
from collections import deque
from collections.abc import Callable
from urllib.parse import urlsplit

from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr

from .auth import AuthSettings, Principal

AUTH_COOKIE = "biore_trial_auth"
CSRF_COOKIE = "biore_trial_csrf"
SESSION_SECONDS = 4 * 60 * 60


class TunnelLogin(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: SecretStr


def password_hash(password: str, salt: bytes | None = None) -> str:
    """仅供部署工具生成密码摘要，不保存明文密码。"""
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt:{salt.hex()}:{digest.hex()}"


class TunnelAuth:
    def __init__(self, settings: AuthSettings, *, clock: Callable[[], float] = time.time) -> None:
        origin = urlsplit(settings.public_origin)
        if (origin.scheme != "http" or origin.hostname not in {"127.0.0.1", "localhost"}
                or origin.path or origin.query or origin.fragment or origin.username
                or origin.password or not origin.port):
            raise ValueError("隧道验收只允许显式端口的HTTP回环来源")
        if not re.fullmatch(r"[A-Za-z0-9._-]{3,64}", settings.tunnel_username):
            raise ValueError("必须配置独立隧道验收账号")
        parts = settings.tunnel_password_hash.split(":")
        if (len(parts) != 3 or parts[0] != "scrypt"
                or not re.fullmatch(r"[0-9a-f]{32}", parts[1])
                or not re.fullmatch(r"[0-9a-f]{64}", parts[2])):
            raise ValueError("必须配置有效的隧道验收密码摘要")
        self.settings = settings
        self._salt = bytes.fromhex(parts[1])
        self._digest = bytes.fromhex(parts[2])
        self._clock = clock
        self._sessions: dict[str, tuple[float, str]] = {}
        self._failures: deque[float] = deque()
        self._lock = threading.RLock()

    def _origin(self, request: Request) -> None:
        if request.headers.get("origin") != self.settings.public_origin:
            raise HTTPException(403, "请求来源不匹配，请从当前日报地址登录")

    def login(self, request: Request, response: Response, supplied: TunnelLogin) -> dict[str, str]:
        self._origin(request)
        password = supplied.password.get_secret_value()
        if len(password) > 256:
            raise HTTPException(400, "账号或密码格式无效")
        with self._lock:
            now = self._clock()
            while self._failures and self._failures[0] <= now - 300:
                self._failures.popleft()
            if len(self._failures) >= 5:
                raise HTTPException(429, "登录尝试过多，请5分钟后重试")
            digest = hashlib.scrypt(password.encode(), salt=self._salt,
                                    n=16384, r=8, p=1, dklen=32)
            valid_password = hmac.compare_digest(digest, self._digest)
            valid_username = hmac.compare_digest(supplied.username.encode(),
                                                  self.settings.tunnel_username.encode())
            if not valid_password or not valid_username:
                self._failures.append(now)
                raise HTTPException(401, "账号或密码错误")
            self._failures.clear()
            self._sessions = {key: value for key, value in self._sessions.items() if value[0] > now}
            if len(self._sessions) >= 64:
                oldest = min(self._sessions, key=lambda key: self._sessions[key][0])
                del self._sessions[oldest]
            token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            self._sessions[hashlib.sha256(token.encode()).hexdigest()] = (
                now + SESSION_SECONDS, hashlib.sha256(csrf.encode()).hexdigest(),
            )
        response.set_cookie(AUTH_COOKIE, token, httponly=True, max_age=SESSION_SECONDS,
                            samesite="strict", path="/")
        response.set_cookie(CSRF_COOKIE, csrf, max_age=SESSION_SECONDS,
                            samesite="strict", path="/")
        return {"username": self.settings.tunnel_username}

    def authenticate(self, request: Request) -> Principal:
        token = request.cookies.get(AUTH_COOKIE, "")
        key = hashlib.sha256(token.encode()).hexdigest()
        with self._lock:
            session = self._sessions.get(key)
            if not token or session is None or session[0] <= self._clock():
                self._sessions.pop(key, None)
                raise HTTPException(401, "请先登录碧柔独立验收账号")
            return Principal("tunnel:" + self.settings.tunnel_username,
                             self.settings.tunnel_username, session[1])

    def verify_write(self, request: Request, principal: Principal) -> None:
        self._origin(request)
        csrf = request.headers.get("x-csrf-token", "")
        if not csrf or not hmac.compare_digest(hashlib.sha256(csrf.encode()).hexdigest(),
                                               principal.csrf_hash):
            raise HTTPException(403, "请求安全校验失败，请重新登录")

    def logout(self, request: Request, response: Response) -> None:
        token = request.cookies.get(AUTH_COOKIE, "")
        with self._lock:
            self._sessions.pop(hashlib.sha256(token.encode()).hexdigest(), None)
        response.delete_cookie(AUTH_COOKIE, path="/", samesite="strict")
        response.delete_cookie(CSRF_COOKIE, path="/", samesite="strict")
