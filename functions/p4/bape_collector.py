"""员工机只导出、下载、保存原始文件，不读取业务表格或核价。"""
from dataclasses import asdict
from hashlib import sha256
import json
from pathlib import Path
import re
from time import time


LOGIN_WAIT_SECONDS = 300
PAGE_WAIT_SECONDS = 30


class BapeCollector:
    brand_code = "BAPE"

    def __init__(self, backend, root, shop_id):
        self.backend, self.root, self.shop_id = backend, Path(root).absolute(), shop_id
        if self.root.resolve() != self.root:
            raise ValueError("BAPE_COLLECTOR_UNSAFE_PATH")
        self.root.mkdir(parents=True, exist_ok=True)

    def directory(self, ident):
        if not isinstance(ident, str) or not re.fullmatch(r"[a-f0-9]{32}", ident):
            raise ValueError("BAPE_CAPTURE_ID_INVALID")
        path = self.root / ident
        if path.resolve() != path or any(p.is_symlink() for p in (path, *path.parents)):
            raise ValueError("BAPE_COLLECTOR_UNSAFE_PATH")
        path.mkdir(exist_ok=True)
        return path

    def save(self, state):
        path = self.directory(state["id"]) / "state.json"
        pending = path.with_suffix(".pending")
        pending.write_text(json.dumps(state, ensure_ascii=False), encoding="utf8")
        pending.replace(path)

    @staticmethod
    def _contracts():
        from bape_launch.catalog_exports import CatalogExportIntent, catalog_export_task_count
        return CatalogExportIntent, catalog_export_task_count

    def step(self, ident, *, connect=None):
        CatalogExportIntent, catalog_export_task_count = self._contracts()
        directory = self.directory(ident)
        path = directory / "state.json"
        state = json.loads(path.read_text("utf8")) if path.exists() else {"id": ident, "phase": "PREPARING", "shop_id": self.shop_id}
        if (state["shop_id"] != self.shop_id or state.get("id") != ident
                or "intent" in state and (state["intent"]["brand_code"], state["intent"]["store_id"],
                    state["intent"]["run_id"]) != (self.brand_code, self.shop_id, ident)):
            raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
        if state["phase"] in ("COMPLETE", "FAILED"):
            return self.public(state)
        if "intent" not in state and (state["phase"] not in ("PREPARING", "WAITING_FOR_USER")
                                      or "platform_ids" in state or "file" in state):
            raise ValueError("BAPE_CAPTURE_INVALID_STATE")
        try:
            if "intent" not in state:
                if state.get("login_until", float("inf")) <= time():
                    raise ValueError("LOGIN_TIMEOUT")
                if state.get("page_until", float("inf")) <= time():
                    raise ValueError("PAGE_TIMEOUT")
            if connect is not None:
                connect()
            if "intent" not in state:
                intent = self.backend.prepare_catalog_export(ident, directory)
                if (intent.run_id != ident or intent.brand_code != self.brand_code or intent.store_id != self.shop_id
                        or intent.container_format != "ZIP" or intent.exclusive_operator is not True):
                    raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
                state.pop("login_until", None)
                state.pop("page_until", None)
                state.pop("error", None)
                state.update(intent=asdict(intent), phase="SUBMITTING", platform_ids=[])
                self.save(state)  # 未知提交只读回，不能重试提交。
                receipt = self.backend.submit_catalog_export(intent)
                if receipt.acknowledged is not True:
                    raise ValueError("BAPE_CAPTURE_SUBMISSION_UNKNOWN")
                state.update(platform_ids=list(receipt.platform_ids), phase="WAITING_EXPORT")
            else:
                intent = CatalogExportIntent(**{**state["intent"], "baseline_ids": tuple(state["intent"]["baseline_ids"])})
                status = self.backend.poll_catalog_export(intent, tuple(state["platform_ids"]))
                state["phase"] = {"WAITING_FOR_OPERATOR": "WAITING_FOR_USER", "AMBIGUOUS": "UNKNOWN", "PENDING": "WAITING_EXPORT", "FAILED": "FAILED", "COMPLETE": "DOWNLOADING"}[status.state]
                if status.state == "COMPLETE":
                    ids = [part.task_id for part in status.parts]
                    if (len(ids) != catalog_export_task_count(intent) or len(set(ids)) != len(ids)
                            or any(part.status != "COMPLETE" or part.task_id in intent.baseline_ids for part in status.parts)
                            or (state["platform_ids"] and set(ids) != set(state["platform_ids"]))):
                        raise ValueError("BAPE_CAPTURE_PARTS_INCOMPLETE")
                    state["platform_ids"] = ids
                    self.save(state)
                    item = self.backend.download_catalog_export(intent, status.parts[0], directory / "downloads")
                    if item.task_id != ids[0] or item.file_name != status.parts[0].file_name:
                        raise ValueError("BAPE_CAPTURE_DOWNLOAD_IDENTITY_MISMATCH")
                    self._read_file(item.path, item.sha256, item.size, directory)
                    state.update(file={k: v for k, v in asdict(item).items() if k in {"task_id", "file_name", "sha256", "size", "created_at", "downloaded_at", "workbook_count"}}, file_path=str(item.path), phase="COMPLETE")
            state.pop("error", None)
        except Exception as exc:
            reason = str(exc).partition(":")[0]
            if reason in {"WAITING_FOR_OPERATOR_LOGIN", "LOGIN_REQUIRED", "PRICE_BROWSER_NOT_CONNECTED", "PRICE_LOGIN_REQUIRED"}:
                if "intent" not in state:
                    state.pop("page_until", None)
                    state.setdefault("login_until", time() + LOGIN_WAIT_SECONDS)
                state.update(phase="WAITING_FOR_USER", error="BAPE_CAPTURE_WAITING_FOR_USER")
            elif reason in {"PRICE_STORE_LOADING", "CATALOG_EXPORT_LOGIN_INFO_NOT_READY"}:
                if "intent" not in state:
                    state.setdefault("page_until", time() + PAGE_WAIT_SECONDS)
                    state["phase"] = "PREPARING"
                else:
                    state["phase"] = "WAITING_EXPORT"
                state["error"] = "BAPE_CAPTURE_PAGE_LOADING"
            else:
                # 导出意图先于提交持久化。只有意图之前的失败可证明没有提交。
                state["phase"] = "UNKNOWN" if "intent" in state else "FAILED"
                state["error"] = {
                    "PRICE_BROWSER_CLOSED": "BAPE_CAPTURE_BROWSER_CLOSED",
                    "PRICE_STORE_IDENTITY_NOT_VERIFIED": "BAPE_CAPTURE_STORE_MISMATCH",
                    "PRICE_BROWSER_TARGET_MISMATCH": "BAPE_CAPTURE_TARGET_MISMATCH",
                    "CATALOG_EXPORT_LOGIN_CHANGED": "BAPE_CAPTURE_LOGIN_CHANGED",
                    "LOGIN_TIMEOUT": "BAPE_CAPTURE_LOGIN_TIMEOUT",
                    "PAGE_TIMEOUT": "BAPE_CAPTURE_PAGE_TIMEOUT",
                }.get(reason, "BAPE_CAPTURE_" + state["phase"])
                if "intent" not in state:
                    state["submission_started"] = False
        self.save(state)
        return self.public(state)

    @staticmethod
    def _read_file(path, digest, size, directory):
        path = Path(path)
        if (path.resolve() != path or not path.is_relative_to(directory) or path.is_symlink()
                or path.stat().st_nlink != 1 or path.stat().st_size != size):
            raise ValueError("BAPE_CAPTURE_FILE_CHANGED")
        content = path.read_bytes()
        if sha256(content).hexdigest() != digest:
            raise ValueError("BAPE_CAPTURE_FILE_CHANGED")
        return content

    def content(self, ident):
        directory = self.directory(ident)
        state = json.loads((directory / "state.json").read_text("utf8"))
        if state["phase"] != "COMPLETE":
            raise ValueError("BAPE_CAPTURE_NOT_READY")
        return self._read_file(state["file_path"], state["file"]["sha256"], state["file"]["size"], directory)

    def status(self, ident):
        path = self.directory(ident) / "state.json"
        if not path.exists():
            return {"phase": "PREPARING"}
        state = json.loads(path.read_text("utf8"))
        if state["id"] != ident or state["shop_id"] != self.shop_id:
            raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
        return self.public(state)

    @staticmethod
    def public(state):
        result = {key: state[key] for key in ("id", "shop_id", "phase", "error") if key in state}
        if (state["phase"] == "FAILED" and state.get("submission_started") is False
                and "intent" not in state and "platform_ids" not in state and "file" not in state):
            result["submission_started"] = False
        if state["phase"] == "COMPLETE":
            result["metadata"] = {"intent": state["intent"], "file": state["file"], "collection_complete": True}
        return result
