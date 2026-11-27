#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DAM UAT 联通与控制台后端。

安全设计：
- 浏览器只能访问 localhost；Key/Secret 永不返回给前端。
- 默认只读。创建图池和上传图片需同时满足 write_enabled、允许目录白名单、
  前端二次确认三个条件。
- 本程序用于 UAT 或管理员分配的专属测试目录，禁止指向业务生产目录。
"""
from __future__ import annotations

import json
import mimetypes
import multipart
import os
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import requests

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = Path(os.environ.get("DAM_CONTROL_CONFIG", str(BASE_DIR / "dam_control.local.json")))
STATIC_DIR = BASE_DIR / "static"
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
REQUEST_TIMEOUT_SECONDS = 20


class DamError(Exception):
    def __init__(self, code: str, message: str, http_status: int = 400) -> None:
        self.code = code
        self.message = message
        self.http_status = http_status
        super().__init__(f"{code}: {message}")


def load_config() -> dict[str, Any]:
    if not CONFIG_PATH.is_file():
        raise DamError(
            "CONFIG_MISSING",
            "未找到 dam_control.local.json。请先由维护人员从示例文件复制并填写本机凭证。",
            503,
        )
    try:
        config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise DamError("CONFIG_INVALID", f"本机配置无法读取：{exc}", 503) from exc

    required = ["host", "key_id", "secret"]
    missing = [key for key in required if not str(config.get(key, "")).strip()]
    if missing:
        raise DamError("CONFIG_INVALID", f"本机配置缺少：{', '.join(missing)}", 503)
    return config


class DamClient:
    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.host = str(config["host"]).rstrip("/")
        self.key_id = str(config["key_id"])
        self.secret = str(config["secret"])
        self.context: dict[str, Any] | None = None

    def _headers(self, include_context: bool = True) -> dict[str, str]:
        headers = {
            "X-DAM-Open-Key": self.key_id,
            "X-DAM-Open-Secret": self.secret,
            "X-Request-Id": str(uuid.uuid4()),
            "Accept": "application/json",
            "Content-Type": "application/json",
        }
        if include_context:
            if not self.context:
                self.resolve_context()
            headers["X-DAM-Open-Tenant"] = str(self.context["tenantCode"])
            headers["X-DAM-Open-Catalog"] = str(self.context["catalogCode"])
        return headers

    def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
        include_context: bool = True,
    ) -> Any:
        try:
            response = requests.request(
                method=method,
                url=f"{self.host}/api/open/v1/{path.lstrip('/')}",
                headers=self._headers(include_context),
                params=params,
                json=payload,
                timeout=REQUEST_TIMEOUT_SECONDS,
            )
        except requests.RequestException as exc:
            raise DamError("NETWORK_ERROR", f"DAM 请求失败：{exc}", 502) from exc

        try:
            envelope = response.json()
        except ValueError as exc:
            raise DamError(
                "INVALID_RESPONSE",
                f"DAM 返回非 JSON 响应（HTTP {response.status_code}）。请确认 host 为 API 服务地址。",
                502,
            ) from exc

        code = str(envelope.get("code", ""))
        if code != "0":
            raise DamError(
                code or "DAM_ERROR",
                str(envelope.get("message") or "DAM 返回未知错误"),
                response.status_code if response.status_code >= 400 else 400,
            )
        return envelope.get("data")

    def request_with_rate_retry(
        self,
        method: str,
        path: str,
        *,
        max_rate_retries: int = 5,
        **kwargs: Any,
    ) -> Any:
        """Like request(), but waits and retries when DAM reports rate limiting."""
        for attempt in range(max_rate_retries):
            try:
                return self.request(method, path, **kwargs)
            except DamError as exc:
                msg = str(exc).lower()
                rate_limited = any(
                    kw in msg
                    for kw in ("频繁", "rate", "throttle", "429", "too many")
                )
                if not rate_limited or attempt == max_rate_retries - 1:
                    raise
                wait = min(2**attempt + 1, 10)
                time.sleep(wait)
        raise RuntimeError("unreachable")

    def resolve_context(self) -> dict[str, Any]:
        bindings = self.request("GET", "bindings", include_context=False)
        if not isinstance(bindings, list) or not bindings:
            raise DamError("NO_BINDINGS", "该 Key 没有可用的 DAM 授权绑定。", 403)

        configured_tenant = str(self.config.get("tenant", "")).strip()
        configured_catalog = str(self.config.get("catalog", "")).strip()
        candidates = [
            item for item in bindings
            if (not configured_tenant or item.get("tenantCode") == configured_tenant)
            and (not configured_catalog or item.get("catalogCode") == configured_catalog)
        ]
        if len(candidates) != 1:
            raise DamError(
                "BINDING_AMBIGUOUS",
                "绑定上下文不唯一。请在本机配置中明确填写 tenant 和 catalog。",
                409,
            )
        self.context = candidates[0]
        return self.context

    def root_folders(self) -> list[dict[str, Any]]:
        context = self.resolve_context()
        scope_mode = context.get("scopeMode")
        root_ids = context.get("rootCollectionIds") or []
        folders: list[dict[str, Any]] = []
        if scope_mode == "FULL_CATALOG":
            data = self.request("GET", "folders/children")
            return data if isinstance(data, list) else []
        for root_id in root_ids:
            data = self.request("GET", "folders/children", params={"parentId": root_id})
            if isinstance(data, list):
                folders.extend(data)
        return folders

    def children(self, parent_id: int | None) -> list[dict[str, Any]]:
        params = {"parentId": parent_id} if parent_id is not None else None
        data = self.request("GET", "folders/children", params=params)
        return data if isinstance(data, list) else []

    def query_assets(self, folder_id: int, include_subfolders: bool = False) -> dict[str, Any]:
        body = {
            "context": {
                "type": "FOLDER",
                "folderId": folder_id,
                "includeSubfolders": include_subfolders,
            },
            "page": 1,
            "pageSize": 20,
            "sort": {"field": "createTime", "order": "desc"},
        }
        data = self.request("POST", "assets/query", payload=body)
        return data if isinstance(data, dict) else {"total": 0, "list": []}

    def create_folder(self, name: str, parent_id: int | None) -> dict[str, Any]:
        payload: dict[str, Any] = {"name": name}
        if parent_id is not None:
            payload["parentId"] = parent_id
        data = self.request("POST", "folders", payload=payload)
        return data if isinstance(data, dict) else {}

    def upload_file(self, folder_id: int, file_path: Path, original_name: str) -> dict[str, Any]:
        try:
            import alibabacloud_oss_v2 as oss
        except ImportError as exc:
            raise DamError(
                "OSS_SDK_MISSING",
                "未安装 alibabacloud-oss-v2，无法执行真实上传。请由维护人员安装依赖后再试。",
                503,
            ) from exc

        size = file_path.stat().st_size
        client_file_id = uuid.uuid4().hex[:16]
        init_data = self.request(
            "POST",
            "upload/sts/init",
            payload={
                "collectionId": folder_id,
                "files": [{"clientFileId": client_file_id, "originalFilename": original_name}],
            },
        )
        items = init_data.get("items") or []
        if len(items) != 1:
            raise DamError("INVALID_RESPONSE", "sts/init 未返回唯一的文件上传项。", 502)

        item = items[0]
        max_size = item.get("maxSize")
        if max_size is not None and size > int(max_size):
            raise DamError("FILE_TOO_LARGE", f"文件超过 DAM 允许上限：{max_size} 字节。", 400)

        credentials = init_data["credentials"]
        config = oss.config.load_default()
        config.credentials_provider = oss.credentials.StaticCredentialsProvider(
            access_key_id=credentials["accessKeyId"],
            access_key_secret=credentials["accessKeySecret"],
            security_token=credentials["securityToken"],
        )
        config.region = init_data["region"]
        config.endpoint = init_data["endpoint"]
        # OSS SDK v2 要求 region 为 cn-shanghai 格式；init 可能返回 oss-cn-shanghai
        if isinstance(config.region, str) and config.region.startswith("oss-"):
            config.region = config.region[4:]
        result = oss.Client(config).put_object_from_file(
            oss.PutObjectRequest(
                bucket=init_data["bucket"],
                key=item["objectKey"],
                content_type=item["contentType"],
            ),
            str(file_path),
        )
        etag = str(getattr(result, "etag", "") or "")
        if not etag:
            raise DamError("UPLOAD_ETAG_MISSING", "OSS 上传未返回 etag，不能向 DAM 完成登记。", 502)

        complete = self.request(
            "POST",
            "upload/sts/complete",
            payload={
                "uploadBatchId": init_data["uploadBatchId"],
                "items": [{"clientFileId": client_file_id, "etag": etag, "size": size}],
            },
        )
        failed = complete.get("failed") or []
        if failed:
            first = failed[0]
            raise DamError(
                str(first.get("errorCode") or "UPLOAD_COMPLETE_FAILED"),
                str(first.get("errorMessage") or "DAM 完成入库失败"),
                400,
            )
        uploaded = complete.get("uploaded") or []
        if not uploaded:
            raise DamError("UPLOAD_COMPLETE_FAILED", "DAM 未返回 uploaded 素材卡片。", 502)
        return {"asset": uploaded[0], "uploadBatchId": init_data.get("uploadBatchId", "")}

    def upload_files_batch(
        self,
        folder_id: int,
        files: list[tuple[Path, str]],
        *,
        batch_size: int = 50,
        workers: int = 4,
        retries: int = 2,
        on_progress=None,
    ) -> list[dict[str, Any]]:
        """批量上传图片到同一图池。

        files 为 [(本地路径, 原始文件名), ...] 列表。每个子批次只调用一次
        sts/init 和一次 sts/complete，OSS 直传在子批次内并行；单文件失败可重试，
        子批次内最多执行一次 STS 刷新。

        on_progress(done, total, item) 在每个文件结果产生后被调用，
        item 与返回列表中的元素结构一致，便于调用方流式记录进度。

        返回与 files 等长的结果列表，每项：
        {"file", "clientFileId", "status": "uploaded"|"failed", "asset", "error", "uploadBatchId"}
        """
        batch_size = max(1, int(batch_size))
        workers = max(1, int(workers))
        retries = max(0, int(retries))
        try:
            import alibabacloud_oss_v2 as oss
        except ImportError as exc:
            raise DamError(
                "OSS_SDK_MISSING",
                "未安装 alibabacloud-oss-v2，无法执行真实上传。请由维护人员安装依赖后再试。",
                503,
            ) from exc

        results: list[dict[str, Any]] = []
        total = len(files)
        done = {"n": 0}
        for start in range(0, total, batch_size):
            chunk = files[start : start + batch_size]
            chunk_results = self._upload_sub_batch(folder_id, chunk, oss, workers, retries)
            results.extend(chunk_results)
            if on_progress is not None:
                for item in chunk_results:
                    done["n"] += 1
                    on_progress(done["n"], total, item)
            if start + batch_size < total:
                time.sleep(1)
        return results

    def _upload_sub_batch(
        self,
        folder_id: int,
        chunk: list[tuple[Path, str]],
        oss: Any,
        workers: int,
        retries: int,
    ) -> list[dict[str, Any]]:
        client_file_ids = [uuid.uuid4().hex[:16] for _ in chunk]
        init_data = self.request_with_rate_retry(
            "POST",
            "upload/sts/init",
            payload={
                "collectionId": folder_id,
                "files": [
                    {"clientFileId": cid, "originalFilename": name}
                    for (_, name), cid in zip(chunk, client_file_ids)
                ],
            },
        )
        items = init_data.get("items") or []
        if len(items) != len(chunk):
            raise DamError(
                "INVALID_RESPONSE",
                f"sts/init 返回 {len(items)} 个上传项，与提交的 {len(chunk)} 个文件不一致。",
                502,
            )
        upload_batch_id = str(init_data.get("uploadBatchId") or "")
        credentials = init_data["credentials"]

        failed_map: dict[str, str] = {}
        pending: list[tuple[int, str, str]] = []
        for idx, ((path, _), item, cid) in enumerate(zip(chunk, items, client_file_ids)):
            size = path.stat().st_size
            max_size = item.get("maxSize")
            if max_size is not None and size > int(max_size):
                failed_map[cid] = f"超过 DAM 允许上限 {max_size} 字节"
                continue
            pending.append((idx, cid, str(item["objectKey"])))

        def build_client() -> Any:
            cfg = oss.config.load_default()
            cfg.credentials_provider = oss.credentials.StaticCredentialsProvider(
                access_key_id=credentials["accessKeyId"],
                access_key_secret=credentials["accessKeySecret"],
                security_token=credentials["securityToken"],
            )
            cfg.region = init_data["region"]
            cfg.endpoint = init_data["endpoint"]
            # OSS SDK v2 要求 region 为 cn-shanghai 格式；init 可能返回 oss-cn-shanghai
            if isinstance(cfg.region, str) and cfg.region.startswith("oss-"):
                cfg.region = cfg.region[4:]
            return oss.Client(cfg)

        refreshed = {"done": False}
        refresh_lock = threading.Lock()

        def maybe_refresh() -> bool:
            """子批次内最多刷新一次 STS 凭证；失败不阻断，由调用方保留原错误。"""
            if refreshed["done"]:
                return True
            with refresh_lock:
                if refreshed["done"]:
                    return True
                try:
                    data = self.refresh_sts(upload_batch_id, client_file_ids)
                    creds: Any = None
                    if isinstance(data, dict):
                        creds = data.get("credentials")
                        if not isinstance(creds, dict):
                            result = data.get("result")
                            if isinstance(result, dict):
                                creds = result.get("credentials")
                    if not isinstance(creds, dict) or not creds.get("accessKeyId"):
                        return False
                    credentials.update(creds)
                    for key in ("region", "endpoint", "bucket"):
                        if isinstance(data, dict) and data.get(key):
                            init_data[key] = data[key]
                    refreshed["done"] = True
                    return True
                except DamError:
                    return False

        def put_one(idx: int, cid: str, object_key: str) -> tuple[int, str, str | None, str | None]:
            last_error: str | None = None
            for attempt in range(retries + 2):
                try:
                    result = build_client().put_object_from_file(
                        oss.PutObjectRequest(
                            bucket=init_data["bucket"],
                            key=object_key,
                            content_type=items[idx]["contentType"],
                        ),
                        str(chunk[idx][0]),
                    )
                    etag = str(getattr(result, "etag", "") or "")
                    if etag:
                        return idx, cid, etag, None
                    last_error = "OSS 上传未返回 etag"
                except Exception as exc:  # noqa: BLE001
                    last_error = str(exc)
                if attempt == 0 and maybe_refresh():
                    continue
                if attempt < retries:
                    time.sleep(min(2**attempt, 5))
            return idx, cid, None, last_error

        uploaded: dict[str, dict[str, Any]] = {}
        if pending:
            with ThreadPoolExecutor(max_workers=max(1, min(workers, len(pending)))) as pool:
                futures = [pool.submit(put_one, idx, cid, key) for idx, cid, key in pending]
                for fut in futures:
                    idx, cid, etag, error = fut.result()
                    if etag:
                        uploaded[cid] = {"size": chunk[idx][0].stat().st_size, "etag": etag}
                    else:
                        failed_map[cid] = error or "OSS 上传失败"

        if uploaded:
            complete = self.request_with_rate_retry(
                "POST",
                "upload/sts/complete",
                payload={
                    "uploadBatchId": upload_batch_id,
                    "items": [
                        {"clientFileId": cid, "etag": info["etag"], "size": info["size"]}
                        for cid, info in uploaded.items()
                    ],
                },
            )
            failed_items = complete.get("failed") or []
            unattributed: list[dict[str, Any]] = []
            for failed in failed_items:
                cid = failed.get("clientFileId")
                if cid in uploaded:
                    failed_map[cid] = str(
                        failed.get("errorMessage") or failed.get("errorCode") or "DAM 完成入库失败"
                    )
                    del uploaded[cid]
                else:
                    unattributed.append(failed)
            # 后端未返回 clientFileId 时，按 complete 提交顺序兜底归属
            if unattributed and not any(f.get("clientFileId") for f in failed_items):
                for cid, failed in zip(list(uploaded.keys()), unattributed):
                    failed_map[cid] = str(
                        failed.get("errorMessage") or failed.get("errorCode") or "DAM 完成入库失败"
                    )
                    del uploaded[cid]

            uploaded_assets = complete.get("uploaded") or []
            asset_by_cid: dict[str, Any] = {}
            for asset in uploaded_assets:
                cid = asset.get("clientFileId")
                if cid:
                    asset_by_cid[cid] = asset
            if asset_by_cid:
                for cid, asset in asset_by_cid.items():
                    if cid in uploaded:
                        uploaded[cid]["asset"] = asset
            else:
                for cid, asset in zip(uploaded.keys(), uploaded_assets):
                    uploaded[cid]["asset"] = asset

        results: list[dict[str, Any]] = []
        for (path, _), cid in zip(chunk, client_file_ids):
            if cid in failed_map:
                results.append(
                    {
                        "file": str(path),
                        "clientFileId": cid,
                        "status": "failed",
                        "asset": None,
                        "error": failed_map[cid],
                        "uploadBatchId": upload_batch_id,
                    }
                )
            else:
                results.append(
                    {
                        "file": str(path),
                        "clientFileId": cid,
                        "status": "uploaded",
                        "asset": uploaded[cid].get("asset"),
                        "error": None,
                        "uploadBatchId": upload_batch_id,
                    }
                )
        return results

    # ---- 以下为 flow HTML 第 9~12 步及附加接口补齐 ----

    def refresh_urls(self, asset_ids: list[int], thumbnail_height: int | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"assetIds": asset_ids}
        if thumbnail_height is not None:
            payload["thumbnailHeight"] = thumbnail_height
        data = self.request("POST", "assets/urls/refresh", payload=payload)
        return data if isinstance(data, dict) else {"items": []}

    def get_asset(self, asset_id: int) -> dict[str, Any]:
        data = self.request("GET", f"assets/{asset_id}")
        return data if isinstance(data, dict) else {}

    def tags_tree(self) -> list[dict[str, Any]]:
        data = self.request("GET", "tags/tree")
        return data if isinstance(data, list) else []

    def tags_folder_scoped(self, collection_id: int) -> list[dict[str, Any]]:
        data = self.request("GET", "tags/folder-scoped", params={"collectionId": collection_id})
        return data if isinstance(data, list) else []

    def bind_tags(self, asset_id: int, tag_ids: list[int]) -> dict[str, Any]:
        data = self.request("POST", f"assets/{asset_id}/tags", payload={"assetId": asset_id, "tagIds": tag_ids})
        return data if isinstance(data, dict) else {}

    def refresh_sts(self, upload_batch_id: str, client_file_ids: list[str] | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"uploadBatchId": upload_batch_id}
        if client_file_ids:
            payload["clientFileIds"] = client_file_ids
        data = self.request("POST", "upload/sts/refresh", payload=payload)
        return data if isinstance(data, dict) else {}

    def sts_status(self, upload_batch_id: str) -> dict[str, Any]:
        data = self.request("GET", "upload/sts/status", params={"uploadBatchId": upload_batch_id})
        return data if isinstance(data, dict) else {}


def safe_folder(folder: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": folder.get("id"),
        "name": folder.get("name"),
        "parentId": folder.get("parentId"),
        "assetCount": folder.get("assetCount"),
        "hasChildren": folder.get("hasChildren"),
    }


class ControlHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        print("[http] " + format % args)

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _error(self, exc: DamError) -> None:
        self._json(exc.http_status, {"ok": False, "code": exc.code, "message": exc.message})

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        try:
            value = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError as exc:
            raise DamError("INVALID_JSON", "请求体不是合法 JSON。") from exc
        if not isinstance(value, dict):
            raise DamError("INVALID_JSON", "请求体必须是 JSON 对象。")
        return value

    def _read_multipart(self) -> tuple[Any, Any]:
        """解析 multipart/form-data（替代 Python 3.13 起已移除的 cgi.FieldStorage）。"""
        environ = {
            "wsgi.input": self.rfile,
            "CONTENT_TYPE": self.headers.get("Content-Type", ""),
            "CONTENT_LENGTH": self.headers.get("Content-Length", "0"),
            "REQUEST_METHOD": "POST",
        }
        try:
            return multipart.parse_form_data(environ)
        except multipart.MultipartError as exc:
            raise DamError("INVALID_MULTIPART", f"multipart 请求体无法解析：{exc}") from exc

    def _client(self) -> tuple[dict[str, Any], DamClient]:
        config = load_config()
        return config, DamClient(config)

    @staticmethod
    def _require_write(config: dict[str, Any], confirmation: str, expected: str) -> None:
        if not bool(config.get("write_enabled", False)):
            raise DamError("WRITE_DISABLED", "本机写入开关未启用。演示默认只读，请先配置专属测试目录。", 403)
        if confirmation != expected:
            raise DamError("WRITE_CONFIRM_REQUIRED", f"请在页面输入 {expected} 后再次确认。", 400)

    @staticmethod
    def _require_allowed(folder_id: int | None, allowed: list[Any], message: str) -> None:
        allowed_ids = {int(item) for item in allowed if str(item).strip()}
        if folder_id is None or folder_id not in allowed_ids:
            raise DamError("TARGET_NOT_ALLOWED", message, 403)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/health":
                config, client = self._client()
                self._json(200, {
                    "ok": True,
                    "environment": "UAT" if "uat" in client.host.lower() else "CUSTOM",
                    "host": client.host,
                    "writeEnabled": bool(config.get("write_enabled", False)),
                    "allowedParentIds": config.get("allowed_parent_ids", []),
                    "allowedFolderIds": config.get("allowed_folder_ids", []),
                })
                return
            if parsed.path == "/api/folders":
                _, client = self._client()
                query = parse_qs(parsed.query)
                raw_parent = query.get("parentId", [None])[0]
                parent_id = int(raw_parent) if raw_parent not in (None, "") else None
                folders = client.children(parent_id)
                self._json(200, {"ok": True, "folders": [safe_folder(item) for item in folders]})
                return
            if parsed.path == "/api/upload-config":
                _, client = self._client()
                data = client.request("GET", "upload/config")
                self._json(200, {"ok": True, "config": data})
                return
            if parsed.path.startswith("/api/assets/") and parsed.path.count("/") == 3:
                # GET /api/assets/{assetId}
                _, client = self._client()
                asset_id = int(parsed.path.rsplit("/", 1)[-1])
                data = client.get_asset(asset_id)
                self._json(200, {"ok": True, "asset": data})
                return
            if parsed.path == "/api/tags/tree":
                _, client = self._client()
                data = client.tags_tree()
                self._json(200, {"ok": True, "tags": data})
                return
            if parsed.path == "/api/tags/folder-scoped":
                _, client = self._client()
                query = parse_qs(parsed.query)
                collection_id = int(query.get("collectionId", [None])[0])
                data = client.tags_folder_scoped(collection_id)
                self._json(200, {"ok": True, "tags": data})
                return
            if parsed.path == "/api/upload/sts/status":
                _, client = self._client()
                query = parse_qs(parsed.query)
                batch_id = str(query.get("uploadBatchId", [""])[0])
                if not batch_id:
                    raise DamError("VALIDATION_ERROR", "缺少 uploadBatchId。")
                data = client.sts_status(batch_id)
                self._json(200, {"ok": True, "status": data})
                return
            if parsed.path == "/":
                self.path = "/index.html"
            return super().do_GET()
        except DamError as exc:
            self._error(exc)
        except ValueError:
            self._json(400, {"ok": False, "code": "INVALID_FOLDER_ID", "message": "folderId 必须是数字。"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/diagnose":
                _, client = self._client()
                binding = client.resolve_context()
                folders = client.root_folders()
                self._json(200, {
                    "ok": True,
                    "environment": "UAT" if "uat" in client.host.lower() else "CUSTOM",
                    "binding": {
                        "tenantCode": binding.get("tenantCode"),
                        "catalogCode": binding.get("catalogCode"),
                        "scopeMode": binding.get("scopeMode"),
                        "rootCollectionIds": binding.get("rootCollectionIds") or [],
                    },
                    "rootFolders": [safe_folder(folder) for folder in folders],
                    "interpretation": "绑定、目录读取已连通。目录 assetCount 与 assets/query 实际结果需分别展示，不可互相替代。",
                })
                return
            if parsed.path == "/api/assets/query":
                body = self._read_json()
                folder_id = int(body.get("folderId"))
                _, client = self._client()
                data = client.query_assets(folder_id, bool(body.get("includeSubfolders", False)))
                self._json(200, {"ok": True, "result": data})
                return
            if parsed.path == "/api/folders/create":
                body = self._read_json()
                config, client = self._client()
                name = str(body.get("name") or "").strip()
                parent_id = int(body.get("parentId")) if body.get("parentId") not in (None, "") else None
                if not 1 <= len(name) <= 80:
                    raise DamError("INVALID_FOLDER_NAME", "图池名称长度须为 1 至 80 个字符。")
                self._require_write(config, str(body.get("confirmation") or ""), "CREATE")
                self._require_allowed(parent_id, config.get("allowed_parent_ids", []), "父目录不在本机允许的测试目录白名单中。")
                result = client.create_folder(name, parent_id)
                self._json(200, {"ok": True, "folder": safe_folder(result), "message": "图池已创建，请记录返回的 folderId。"})
                return
            if parsed.path == "/api/upload":
                config, client = self._client()
                form, files = self._read_multipart()
                confirmation = str((form.getall("confirmation") or [""])[0])
                folder_id = int((form.getall("folderId") or ["0"])[0])
                self._require_write(config, confirmation, "UPLOAD")
                self._require_allowed(folder_id, config.get("allowed_folder_ids", []), "上传目标不在本机允许的专属测试图池白名单中。")
                file_parts = files.getall("file")
                if not file_parts or not getattr(file_parts[0], "file", None):
                    raise DamError("FILE_MISSING", "请选择要上传的图片文件。")
                upload = file_parts[0]
                filename = Path(str(upload.filename or "upload.bin")).name
                suffix = Path(filename).suffix
                temp_path: Path | None = None
                try:
                    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
                        remaining = MAX_UPLOAD_BYTES + 1
                        while remaining:
                            chunk = upload.file.read(min(1024 * 1024, remaining))
                            if not chunk:
                                break
                            tmp.write(chunk)
                            remaining -= len(chunk)
                        temp_path = Path(tmp.name)
                    if temp_path.stat().st_size > MAX_UPLOAD_BYTES:
                        raise DamError("LOCAL_FILE_TOO_LARGE", "演示控制台单文件限制为 50MB；请改用正式批量上传能力。")
                    result = client.upload_file(folder_id, temp_path, filename)
                finally:
                    if temp_path and temp_path.exists():
                        temp_path.unlink()
                self._json(200, {
                    "ok": True,
                    "asset": result["asset"],
                    "uploadBatchId": result.get("uploadBatchId", ""),
                    "message": "DAM 已返回素材结果。请继续按 assetId 回查确认归属和状态。",
                })
                return
            if parsed.path == "/api/upload/batch":
                body = self._read_json()
                config, client = self._client()
                folder_id = int(body.get("folderId") or 0)
                self._require_write(config, str(body.get("confirmation") or ""), "UPLOAD")
                self._require_allowed(folder_id, config.get("allowed_folder_ids", []), "上传目标不在本机允许的专属测试图池白名单中。")
                raw_files = body.get("files") or []
                files: list[tuple[Path, str]] = []
                for item in raw_files:
                    path = Path(str(item.get("path") or ""))
                    name = str(item.get("originalName") or path.name)
                    if not path.is_file():
                        raise DamError("FILE_MISSING", f"本地文件不存在：{path}", 400)
                    files.append((path, name))
                if not files:
                    raise DamError("FILE_MISSING", "没有可上传的文件。", 400)
                results = client.upload_files_batch(folder_id, files)
                out = []
                for (path, name), result in zip(files, results):
                    asset = result.get("asset") or {}
                    out.append({
                        "originalName": name,
                        "status": result.get("status"),
                        "assetId": asset.get("id") or asset.get("assetId") or "",
                        "error": result.get("error"),
                    })
                self._json(200, {"ok": True, "results": out})
                return
            if parsed.path == "/api/assets/urls/refresh":
                body = self._read_json()
                _, client = self._client()
                asset_ids = [int(x) for x in (body.get("assetIds") or [])]
                if not asset_ids:
                    raise DamError("VALIDATION_ERROR", "assetIds 不能为空。")
                data = client.refresh_urls(asset_ids)
                self._json(200, {"ok": True, "result": data})
                return
            if parsed.path.startswith("/api/assets/") and parsed.path.endswith("/tags"):
                # POST /api/assets/{assetId}/tags
                body = self._read_json()
                config, client = self._client()
                asset_id = int(parsed.path.split("/")[-2])
                tag_ids = [int(x) for x in (body.get("tagIds") or [])]
                if not tag_ids:
                    raise DamError("VALIDATION_ERROR", "tagIds 不能为空。")
                self._require_write(config, str(body.get("confirmation") or ""), "TAG")
                data = client.bind_tags(asset_id, tag_ids)
                self._json(200, {"ok": True, "asset": data, "message": "标签已绑定。"})
                return
            if parsed.path == "/api/upload/sts/refresh":
                body = self._read_json()
                config, client = self._client()
                batch_id = str(body.get("uploadBatchId") or "")
                if not batch_id:
                    raise DamError("VALIDATION_ERROR", "uploadBatchId 不能为空。")
                self._require_write(config, str(body.get("confirmation") or ""), "REFRESH")
                client_file_ids = body.get("clientFileIds")
                data = client.refresh_sts(batch_id, client_file_ids if isinstance(client_file_ids, list) else None)
                self._json(200, {"ok": True, "result": data, "message": "STS 凭证已刷新。"})
                return
            self._json(404, {"ok": False, "code": "NOT_FOUND", "message": "接口不存在。"})
        except DamError as exc:
            self._error(exc)
        except ValueError:
            self._json(400, {"ok": False, "code": "INVALID_INPUT", "message": "folderId 或请求参数格式不正确。"})
        except Exception as exc:
            self._json(500, {"ok": False, "code": "UNEXPECTED_ERROR", "message": f"本地控制台异常：{exc}"})


def main() -> None:
    os.chdir(STATIC_DIR)
    server = ThreadingHTTPServer(("127.0.0.1", 8767), ControlHandler)
    print("DAM 控制台已启动：http://127.0.0.1:8767")
    print("仅监听本机 127.0.0.1；按 Ctrl+C 停止。")
    server.serve_forever()


if __name__ == "__main__":
    main()
