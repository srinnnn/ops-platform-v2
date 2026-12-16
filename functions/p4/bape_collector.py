"""员工机只导出、下载、保存原始文件，不读取业务表格或核价。"""
from dataclasses import asdict
from hashlib import sha256
import json
from pathlib import Path
import re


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

    def step(self, ident):
        from bape_launch.catalog_exports import CatalogExportIntent, catalog_export_task_count
        directory = self.directory(ident)
        path = directory / "state.json"
        state = json.loads(path.read_text("utf8")) if path.exists() else {"id": ident, "phase": "PREPARING", "shop_id": self.shop_id}
        if (state["shop_id"] != self.shop_id or state.get("id") != ident
                or "intent" in state and (state["intent"]["brand_code"], state["intent"]["store_id"],
                    state["intent"]["run_id"]) != (self.brand_code, self.shop_id, ident)):
            raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
        if state["phase"] in ("COMPLETE", "FAILED"):
            return self.public(state)
        try:
            if "intent" not in state:
                intent = self.backend.prepare_catalog_export(ident, directory)
                if (intent.run_id != ident or intent.brand_code != self.brand_code or intent.store_id != self.shop_id
                        or intent.container_format != "ZIP" or intent.exclusive_operator is not True):
                    raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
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
            # 登录等待可继续读回；任何可能已提交的异常都不能回到PREPARING。
            reason = str(exc).split(":")[0]
            if reason in {"WAITING_FOR_OPERATOR_LOGIN", "LOGIN_REQUIRED", "PRICE_BROWSER_NOT_CONNECTED", "PRICE_LOGIN_REQUIRED"}:
                state["phase"] = "WAITING_FOR_USER"
            elif reason == "CATALOG_EXPORT_LOGIN_CHANGED":
                state["phase"] = "FAILED"
            else:
                state["phase"] = "UNKNOWN" if "intent" in state else "FAILED"
            state["error"] = "BAPE_CAPTURE_" + state["phase"]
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
        return self.public(json.loads(path.read_text("utf8"))) if path.exists() else {"phase": "PREPARING"}

    @staticmethod
    def public(state):
        result = {key: state[key] for key in ("id", "shop_id", "phase", "error") if key in state}
        if state["phase"] == "COMPLETE":
            result["metadata"] = {"intent": state["intent"], "file": state["file"], "collection_complete": True}
        return result
