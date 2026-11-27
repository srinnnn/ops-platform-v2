"""Build a secret-free extension package bound to the deployment's public origin."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile

FILES = ("manifest.json", "bridge.js", "worker.js", "popup.html", "popup.js")
EXTENSION_VERSION = "0.9.0"


def extension_root() -> Path:
    configured = os.getenv("BIORE_EXTENSION_ROOT")
    if configured:
        return Path(configured)
    packaged = Path(__file__).with_name("extension")
    if packaged.is_dir():
        return packaged
    return Path(__file__).resolve().parents[4] / "biore-daily-report前端" / "browser-extension"


def validate_origin(origin: str, *, allowed_http_origin: str = "") -> str:
    """公网HTTP必须由部署者显式批准完整来源；不放宽路径和凭据限制。"""
    url = urlsplit(origin)
    if (
        any(character.isspace() for character in origin)
        or url.path not in {"", "/"}
        or url.query
        or url.fragment
        or url.username
        or url.password
        or not url.hostname
        or "*" in url.hostname
        or url.port == 0
        or (
            url.scheme != "https"
            and not (
                url.scheme == "http"
                and (
                    url.hostname in {"127.0.0.1", "localhost"}
                    or origin.rstrip("/") == allowed_http_origin.rstrip("/")
                )
            )
        )
    ):
        raise ValueError("插件来源必须为HTTPS、本机HTTP或部署者明确批准的HTTP来源")
    return origin.rstrip("/")


def build_extension(
    origin: str, root: Path | None = None, *, allowed_http_origin: str = "",
) -> bytes:
    origin = validate_origin(origin, allowed_http_origin=allowed_http_origin)
    url = urlsplit(origin)
    root = root or extension_root()
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    # Domain matching cannot restrict ports, so the bridge and worker also compare exact origins.
    match = f"{url.scheme}://{url.hostname}/*"
    merchant = [
        "https://sycm.taobao.com/*",
        "https://myseller.taobao.com/*",
        "https://trade.taobao.com/*",
        "https://loginmyseller.taobao.com/*",
        "https://one-fetch-report.oss-cn-zhangjiakou.aliyuncs.com/*",
    ]
    manifest["host_permissions"] = [*merchant, match]
    manifest["content_scripts"][0]["matches"] = [match]
    config = {"server_origin": origin, "transport": "server", "version": manifest["version"]}
    buffer = io.BytesIO()
    with ZipFile(buffer, "w", compression=ZIP_DEFLATED) as archive:
        for filename in FILES:
            content = (
                json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
                if filename == "manifest.json"
                else (root / filename).read_bytes()
            )
            archive.writestr("biore-collector/" + filename, content)
        archive.writestr(
            "biore-collector/server-config.json",
            json.dumps(config, ensure_ascii=False).encode("utf-8"),
        )
        archive.writestr(
            "安装说明.txt",
            (
                f"碧柔日报采集助手 {manifest['version']}\n适用网站：{origin}\n\n"
                "内部试用安装：\n1. 将整个ZIP解压到固定文件夹。\n"
                "2. 在Chrome打开 chrome://extensions ，打开开发者模式。\n"
                "3. 点击加载已解压的扩展程序，选择biore-collector文件夹。\n"
                f"4. 返回{origin}并刷新页面，点击检查连接。\n\n"
                "无需安装Python、Office或本地接收程序。商家登录和验证码由本人完成。\n"
                "此包为内部试用包。常规一键安装需要Chrome商店发布或企业管理员分发。\n"
                "插件连接成功不代表后台来源适配和完整日报已通过验收。\n"
            ).encode(),
        )
    return buffer.getvalue()
