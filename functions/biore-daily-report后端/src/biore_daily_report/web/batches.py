"""Persistent monthly batches, with immutable per-day attempts and checked checkpoints."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import shutil
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any, cast

from fastapi import HTTPException

from ..adapters.audit.exception_writer import write_exception_workbook
from ..adapters.readers.page_input_reader import read_page_input
from ..application.business_experience import transient_failure
from ..application.input_discovery import discover_inputs
from ..application.pipeline import CONFIG_ROOT
from ..application.range_report import (
    calculation_fingerprint,
    date_snapshot,
    file_hash,
    range_dates,
    validate_range_template,
    verify_range_result,
    write_json_atomic,
)
from ..core.models import Issue
from .collection import CollectionService
from .jobs import JobManager, JobRecord


def _now() -> str:
    return datetime.now(UTC).isoformat()


class BatchService:
    def __init__(
        self, manager: JobManager, collector: CollectionService, *,
        file_only: bool = False, public_path: str = ""
    ) -> None:
        self.manager, self.collector = manager, collector
        self.file_only = file_only
        self.public_path = public_path
        # Shared with collection to keep lease admission and hand-off atomic.
        self.lock = collector.lock
        self.records: dict[str, dict[str, Any]] = {}
        self.template_provider: Callable[[dict[str, Any]], Path] | None = None
        self.day_publisher: Callable[[dict[str, Any], JobRecord], None] | None = None
        self.shared_finalizer: Callable[[dict[str, Any]], None] | None = None
        self.admission: Callable[[dict[str, Any]], None] | None = None
        self.dependency_checker: Callable[[date], None] | None = None
        root = manager.data_root / "batches"
        saved = manager.store.all("batches")
        for path in root.glob("*/batch.json"):
            if path.parent.name not in saved:
                saved[path.parent.name] = (
                    manager.store.load("batches", path.parent.name, path) or {}
                )
        for record in saved.values():
            if record["state"] not in {"succeeded", "paused", "awaiting_inputs"}:
                record["state"] = "paused"
                record["error"] = "服务重启，已保留检查点，请点击继续"
            record["token_hash"] = ""
            self.records[record["batch_id"]] = record
            self._save(record)
        manager.listeners.append(self._completed)
        collector.refresh_batch_lease = self._refresh_lease

    def directory(self, batch_id: str) -> Path:
        if len(batch_id) != 32 or any(c not in "0123456789abcdef" for c in batch_id):
            raise HTTPException(404, "批次不存在")
        return self.manager.data_root / "batches" / batch_id

    def _save(self, record: dict[str, Any]) -> None:
        self.manager.store.save(
            "batches",
            record["batch_id"],
            record,
            mirror=lambda: write_json_atomic(
                self.directory(record["batch_id"]) / "batch.json", record
            ),
        )

    def get(self, batch_id: str, owner: str) -> dict[str, Any]:
        self.directory(batch_id)
        record = self.records.get(batch_id)
        if record is None or record["owner_id"] != owner or record.get("shared_ref"):
            raise HTTPException(404, "批次不存在")
        return record

    def _source(self, record: dict[str, Any]) -> Path:
        return self.directory(record["batch_id"]) / "template.xlsx"

    def _checkpoint(self, record: dict[str, Any]) -> Path:
        if record.get("shared_ref") and self.template_provider:
            return self.template_provider(record)
        return Path(record["checkpoint"]) if record["checkpoint"] else self._source(record)

    def _integrity(self, record: dict[str, Any]) -> None:
        if file_hash(self._source(record)) != record["template_sha256"]:
            raise ValueError("批次源模板哈希变化，请重新创建批次")
        if (
            record["checkpoint"]
            and file_hash(Path(record["checkpoint"])) != record["checkpoint_sha256"]
        ):
            raise ValueError("检查点哈希变化，禁止继续使用")

    def check_mode(self, mode: str) -> None:
        if mode not in {"chrome", "files"}:
            raise ValueError("未知数据来源")
        if self.file_only and mode != "files":
            raise HTTPException(503, "等待 Core 员工执行端接入，请使用文件制作")

    def create(
        self, start: date, end: date, owner: str, template: Path, mode: str
    ) -> dict[str, Any]:
        self.check_mode(mode)
        days = range_dates(start, end)
        validate_range_template(template, days)
        batch_id = self.manager.new_job_id()
        directory = self.directory(batch_id)
        directory.mkdir(parents=True)
        shutil.copyfile(template, directory / "template.xlsx")
        record: dict[str, Any] = {
            "batch_id": batch_id,
            "owner_id": owner,
            "mode": mode,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "created_at": _now(),
            "state": "awaiting_inputs" if mode == "files" else "ready",
            "error": None,
            "token_hash": "",
            "expires_at": None,
            "template_sha256": file_hash(directory / "template.xlsx"),
            "calculation_fingerprint": calculation_fingerprint(),
            "checkpoint": None,
            "checkpoint_sha256": None,
            "revision": 0,
            "files": {},
            "issues": [],
            "days": [
                {
                    "date": day.isoformat(),
                    "state": "pending",
                    "inputs": None,
                    "attempts": [],
                    "snapshot": None,
                    "job_id": None,
                }
                for day in days
            ],
        }
        record["revisions"] = [
            {
                "revision": 0,
                "calculation_fingerprint": record["calculation_fingerprint"],
                "created_at": _now(),
            }
        ]
        with self.lock:
            self.records[batch_id] = record
            self._save(record)
        return record

    def _day(self, record: dict[str, Any], day: date) -> dict[str, Any]:
        for item in record["days"]:
            if item["date"] == day.isoformat():
                return cast(dict[str, Any], item)
        raise HTTPException(400, "日期不在批次范围内")

    def set_inputs(self, record: dict[str, Any], day: date, directory: Path, page: Path) -> None:
        with self.lock:
            if record["mode"] != "files" or record["state"] not in {"awaiting_inputs", "paused"}:
                raise HTTPException(409, "请先暂停文件批次再补充输入")
            item = self._day(record, day)
            if item["state"] == "succeeded":
                raise HTTPException(409, "该日期已完成，不允许覆盖")
            # Input recognition uses content. Full gates run again against the checkpoint.
            bundle = discover_inputs(
                directory, self._source(record), CONFIG_ROOT / "input_contracts.yaml"
            )
            from ..adapters.readers.child_order_reader import read_child_orders
            from ..adapters.readers.core_daily_reader import read_core_daily
            from ..adapters.readers.item_rank_reader import read_item_rank
            from ..adapters.readers.parent_order_reader import read_parent_orders

            read_core_daily(bundle.i1_core_daily, day)
            read_item_rank(bundle.i2_item_rank, day)
            read_child_orders(bundle.i3_child_orders, day)
            read_parent_orders(bundle.i4_parent_orders, day)
            read_page_input(page, day)
            self._record_inputs(item, directory, page)
            item["state"] = "ready"
            self._save(record)

    @staticmethod
    def _record_inputs(item: dict[str, Any], directory: Path, page: Path) -> None:
        paths = sorted(directory.iterdir()) + [page]
        for name in (
            "shopping.json",
            "evidence.json",
            "corrections.json",
            "reused-evidence.json",
            "acquisition_manifest.json",
        ):
            extra = directory.parent / name
            if extra.is_file():
                paths.append(extra)
        item["inputs"] = {
            "directory": str(directory.resolve()),
            "page": str(page.resolve()),
            "hashes": {str(path.resolve()): file_hash(path) for path in paths},
        }

    def _verify_inputs(self, item: dict[str, Any]) -> None:
        for path, digest in item["inputs"]["hashes"].items():
            if file_hash(Path(path)) != digest:
                raise ValueError(f"{item['date']} 原始输入哈希变化，拒绝继续")

    def _lease(self, record: dict[str, Any]) -> None:
        self.collector.expire_collections()
        self._refresh_lease()
        lease = self.collector.batch_lease
        if lease and lease != record["batch_id"]:
            other = self.records.get(lease)
            if (
                other
                and other["expires_at"]
                and (
                    datetime.fromisoformat(other["expires_at"]) <= datetime.now(UTC)
                    or self._disconnected(other)
                )
            ):
                self.pause(other, "批次采集授权已过期，请重新登录后继续")
            else:
                raise HTTPException(409, "当前店铺有其他批次正在采集，请稍后再试")
        singles = [
            job
            for job in self.manager.list()
            if job.state in {"awaiting_login", "collecting", "validating"}
            and job.collection.get("batch_id") != record["batch_id"]
        ]
        if singles:
            raise HTTPException(409, "当前店铺有其他采集任务，请等待其完成或停止")
        self.collector.batch_lease = record["batch_id"]

    def _refresh_lease(self) -> None:
        lease = self.collector.batch_lease
        record = self.records.get(lease) if lease else None
        if record and (
            self._disconnected(record)
            or (
                record.get("expires_at")
                and datetime.fromisoformat(record["expires_at"]) <= datetime.now(UTC)
            )
        ):
            if record["state"] == "succeeded":
                self.collector.batch_lease = None
            else:
                self.pause(record, "采集授权过期或助手失联，已保留进度，请继续")

    def resume(self, record: dict[str, Any], *, recollect: bool = False) -> str | None:
        self.check_mode(record["mode"])
        with self.lock:
            if self.admission:
                self.admission(record)
            self._refresh_lease()
            if record["mode"] == "chrome" and record["state"] == "ready" and record["token_hash"]:
                raise HTTPException(409, "插件正在协调下一日期，请先停止或等待完成")
            if record["state"] in {"collecting", "running", "validating"}:
                raise HTTPException(409, "批次正在执行，请先停止或等待当前日期完成")
            if record["state"] == "succeeded":
                raise HTTPException(409, "批次已完成，请下载结果")
            jobs = [self.manager.get(item["job_id"]) for item in record["days"] if item["job_id"]]
            if any(job and job.state in {"queued", "running"} for job in jobs):
                raise HTTPException(409, "当前日期制作尚未退出，请稍后继续")
            self._integrity(record)
            fingerprint = calculation_fingerprint()
            if record["calculation_fingerprint"] != fingerprint:
                if record.get("shared_ref"):
                    raise ValueError("共享流程计算配置已变化，请重新开始或发起重建，旧版本仍可下载")
                record["revision"] += 1
                record["checkpoint"] = record["checkpoint_sha256"] = None
                record["files"], record["issues"] = {}, []
                for item in record["days"]:
                    item["state"], item["snapshot"], item["job_id"] = "pending", None, None
                record["calculation_fingerprint"] = fingerprint
                record["revisions"].append(
                    {
                        "revision": record["revision"],
                        "calculation_fingerprint": fingerprint,
                        "created_at": _now(),
                    }
                )
            pending = next((item for item in record["days"] if item["state"] != "succeeded"), None)
            if pending and not pending["inputs"] and pending["job_id"]:
                saved = self.manager.job_dir(pending["job_id"]) / "uploads"
                if (saved / "acquisition_manifest.json").is_file():
                    self._record_inputs(pending, saved / "inputs", saved / "pages.json")
            if recollect and pending:
                if record["mode"] != "chrome":
                    raise HTTPException(400, "文件模式请重新上传该日期输入")
                pending["inputs"], pending["job_id"] = None, None
            if pending and not pending["inputs"]:
                pending["job_id"], pending["state"] = None, "pending"
            record["error"] = None
            record["state"] = "ready"
            record["last_seen"] = _now()
            token: str | None = None
            if record["mode"] == "chrome":
                self._lease(record)
                token = secrets.token_urlsafe(32)
                record["token_hash"] = hashlib.sha256(token.encode()).hexdigest()
                record["expires_at"] = (datetime.now(UTC) + timedelta(hours=24)).isoformat()
            self._save(record)
            self._advance(record)
            return token

    def pause(self, record: dict[str, Any], reason: str = "已停止，保留进度，可继续") -> None:
        with self.lock:
            if record["state"] == "succeeded":
                raise HTTPException(409, "批次已完成")
            record["state"], record["error"], record["token_hash"] = "paused", reason, ""
            for item in record["days"]:
                job = self.manager.get(item["job_id"]) if item["job_id"] else None
                if job and job.state in {"awaiting_login", "collecting", "validating"}:
                    self.manager._update(
                        job.job_id,
                        state="cancelled",
                        collection={**job.collection, "token_hash": ""},
                    )
                    item["state"] = "paused"
            if self.collector.batch_lease == record["batch_id"]:
                self.collector.batch_lease = None
            self._save(record)

    def authorize(self, batch_id: str, authorization: str) -> dict[str, Any]:
        self.directory(batch_id)
        with self.lock:
            record = self.records.get(batch_id)
            token = (
                authorization.removeprefix("Bearer ") if authorization.startswith("Bearer ") else ""
            )
            if (
                not record
                or not token
                or not record["token_hash"]
                or not hmac.compare_digest(
                    hashlib.sha256(token.encode()).hexdigest(), record["token_hash"]
                )
            ):
                raise HTTPException(401, "批次采集授权无效或已撤销")
            if datetime.fromisoformat(record["expires_at"]) <= datetime.now(UTC):
                self.pause(record, "批次采集授权已过期，请重新登录后继续")
                raise HTTPException(401, "批次采集授权已过期")
            if self._disconnected(record):
                self.pause(record, "采集助手连接中断，已保留进度，请在网站继续")
                raise HTTPException(401, "采集助手连接中断")
            return record

    @staticmethod
    def _disconnected(record: dict[str, Any]) -> bool:
        return bool(
            record["mode"] == "chrome"
            and record["state"] not in {"paused", "succeeded"}
            and record.get("last_seen")
            and datetime.now(UTC) - datetime.fromisoformat(record["last_seen"])
            > timedelta(seconds=90)
        )

    def heartbeat(self, record: dict[str, Any]) -> None:
        with self.lock:
            record["last_seen"] = _now()
            self._save(record)

    def _advance(self, record: dict[str, Any]) -> None:
        if record["state"] == "paused":
            return
        self._integrity(record)
        if record["calculation_fingerprint"] != calculation_fingerprint():
            raise ValueError("计算配置在批次运行中变化，请点击继续，从已保存输入重新计算")
        item = next((item for item in record["days"] if item["state"] != "succeeded"), None)
        if item is None:
            record["state"] = "validating"
            self._save(record)
            self.manager.enqueue(lambda: self._finalize(record))
            return
        if record.get("shared_ref") and self.dependency_checker:
            self.dependency_checker(date.fromisoformat(item["date"]))
        if item["inputs"]:
            self._verify_inputs(item)
            job_id = self.manager.new_job_id()
            item["job_id"], item["state"] = job_id, "running"
            item["attempts"].append(job_id)
            record["state"] = "running"
            self._save(record)
            self.manager.submit(
                job_id,
                date.fromisoformat(item["date"]),
                self._checkpoint(record),
                Path(item["inputs"]["directory"]),
                Path(item["inputs"]["page"]),
                record["owner_id"],
                batch_id=record["batch_id"],
            )
        else:
            record["state"] = "ready" if record["mode"] == "chrome" else "awaiting_inputs"
            self._save(record)

    def next_collection(self, record: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            self.heartbeat(record)
            if record["state"] in {"succeeded", "paused"}:
                return {"state": record["state"], "error": record["error"]}
            recovery_id = record.pop("recovery_pending", None)
            if recovery_id:
                job = self.manager.get(recovery_id)
                if not job or job.batch_id != record["batch_id"]:
                    raise ValueError("恢复任务关联失效")
                token = secrets.token_urlsafe(32)
                self.manager.update_collection(
                    job.job_id,
                    collection={
                        **job.collection,
                        "token_hash": hashlib.sha256(token.encode()).hexdigest(),
                        "expires_at": (datetime.now(UTC) + timedelta(hours=2)).isoformat(),
                    },
                )
                record["state"] = "collecting"
                self._save(record)
                return {
                    "state": "collecting",
                    "task": {
                        "job_id": job.job_id,
                        "report_date": job.report_date.isoformat(),
                        "collector_token": token,
                    },
                }
            item = next((item for item in record["days"] if item["state"] != "succeeded"), None)
            if item and item["job_id"]:
                job = self.manager.get(item["job_id"])
                if job and job.state in {"failed", "cancelled"}:
                    self.pause(record, job.error or "当前日期采集或制作失败，请查看异常并继续")
                    return {"state": "paused", "error": record["error"]}
            if record["state"] != "ready" or item is None:
                return {"state": "waiting"}
            self._integrity(record)
            self._lease(record)
            job, token = self.collector.create(
                date.fromisoformat(item["date"]),
                record["owner_id"],
                self._checkpoint(record),
                batch_id=record["batch_id"],
            )
            item["job_id"], item["state"] = job.job_id, "collecting"
            item["attempts"].append(job.job_id)
            record["state"] = "collecting"
            self._save(record)
            return {
                "state": "collecting",
                "task": {
                    "job_id": job.job_id,
                    "report_date": item["date"],
                    "collector_token": token,
                },
            }

    def _completed(self, job: JobRecord) -> None:
        if not job.batch_id:
            return
        with self.lock:
            record = self.records[job.batch_id]
            item = self._day(record, job.report_date)
            if item["job_id"] != job.job_id:
                return
            if item["state"] == "succeeded":
                return
            previous_checkpoint = record["checkpoint"], record["checkpoint_sha256"]
            published = False
            try:
                root = self.manager.job_dir(job.job_id) / "uploads"
                if not item["inputs"] and (root / "acquisition_manifest.json").is_file():
                    self._record_inputs(item, root / "inputs", root / "pages.json")
                if job.state != "succeeded" or "report" not in job.files:
                    item["state"] = "failed"
                    detail = next(
                        (
                            issue["message"]
                            for issue in job.issues
                            if issue.get("severity") == "error"
                            and issue.get("code") != "PIPELINE_FAILED"
                        ),
                        None,
                    )
                    reason = job.error or detail or "当前日期制作失败，详情见待补录中的异常清单"
                    if not self._retry(record, item, reason):
                        self.pause(record, reason)
                    return
                self._integrity(record)
                if record["calculation_fingerprint"] != calculation_fingerprint():
                    raise ValueError("计算配置在制作中变化，请继续并重新计算已保存日期")
                report = Path(job.files["report"])
                item["snapshot"] = date_snapshot(report, job.report_date)
                item["state"] = "succeeded"
                record["checkpoint"] = str(report)
                record["checkpoint_sha256"] = file_hash(report)
                record["issues"].extend(
                    {**issue, "report_date": item["date"]} for issue in job.issues
                )
                if record.get("shared_ref") and self.day_publisher:
                    self.day_publisher(record, job)
                    published = True
                if record["state"] != "paused":
                    record["state"] = "ready"
                self._save(record)
                self._advance(record)
            except Exception as exc:
                if record.get("shared_ref") and not published:
                    item["state"] = "failed"
                    record["checkpoint"], record["checkpoint_sha256"] = previous_checkpoint
                self.pause(record, str(exc.detail) if isinstance(exc, HTTPException) else str(exc))

    def _retry(self, record: dict[str, Any], item: dict[str, Any], reason: str) -> bool:
        # Only a verified-input calculation retry. Never restart an official export.
        if (
            not item.get("inputs")
            or not transient_failure(reason)
            or item.get("automatic_retries", 0) >= 2
        ):
            return False
        self._verify_inputs(item)
        item["automatic_retries"] = item.get("automatic_retries", 0) + 1
        item["state"] = "pending"
        record["error"] = None
        record["state"] = "ready"
        record["notice"] = "正在重试，已完成数据已保存，无需重新提交。"
        self._save(record)
        self._advance(record)
        return True

    def _finalize(self, record: dict[str, Any]) -> None:
        with self.lock:
            if record["state"] == "paused":
                return
            try:
                self._integrity(record)
                if record["calculation_fingerprint"] != calculation_fingerprint():
                    raise ValueError("计算配置在最终核验前变化，请继续并重新计算已保存日期")
                if record.get("shared_ref") and self.shared_finalizer:
                    self.shared_finalizer(record)
                    record["state"] = "succeeded"
                    self._save(record)
                    if self.collector.batch_lease == record["batch_id"]:
                        self.collector.batch_lease = None
                    return
                for item in record["days"]:
                    self._verify_inputs(item)
                snapshots = {item["date"]: item["snapshot"] for item in record["days"]}
                checkpoint = self._checkpoint(record)
                verify_range_result(checkpoint, snapshots)
                directory = (
                    self.directory(record["batch_id"])
                    / "output"
                    / f"revision-{record['revision']}-{secrets.token_hex(8)}"
                )
                directory.mkdir(parents=True, exist_ok=True)
                target = directory / f"碧柔日报_{record['start_date']}_至_{record['end_date']}.xlsx"
                if target.exists():
                    raise ValueError("最终文件已存在，拒绝覆盖")
                temporary = target.with_suffix(".tmp")
                shutil.copyfile(checkpoint, temporary)
                temporary.replace(target)
                record["run_status"] = (
                    "completed_with_warnings" if record["issues"] else "completed"
                )
                exceptions = directory / "异常清单.xlsx"
                write_exception_workbook(
                    [
                        Issue.model_validate(
                            {**issue, "message": f"{issue['report_date']}：{issue['message']}"}
                        )
                        for issue in record["issues"]
                    ],
                    exceptions,
                )
                record["files"] = {
                    "report": str(target),
                    "manifest": str(directory / "run_manifest.json"),
                    "exceptions": str(exceptions),
                }
                manifest = {
                    key: value
                    for key, value in record.items()
                    if key not in {"token_hash", "owner_id", "expires_at"}
                }
                manifest["state"] = "succeeded"
                manifest["output_sha256"] = file_hash(target)
                write_json_atomic(directory / "run_manifest.json", manifest)
                # Keep the completion grant until expiry so a waiting plugin can observe success.
                published = {**record, "state": "succeeded"}
                self._save(published)
                record.update(published)
                if self.collector.batch_lease == record["batch_id"]:
                    self.collector.batch_lease = None
            except Exception as exc:
                self.pause(record, str(exc))

    def payload(self, record: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            if self._disconnected(record):
                self.pause(record, "采集助手连接中断，已保留进度，请在网站继续")
            result = {
                key: record.get(key)
                for key in (
                    "batch_id",
                    "start_date",
                    "end_date",
                    "mode",
                    "created_at",
                    "state",
                    "error",
                    "run_status",
                    "issues",
                )
            }
            result["completed_days"] = sum(item["state"] == "succeeded" for item in record["days"])
            result["can_resume"] = record["state"] in {"paused", "awaiting_inputs"} or (
                record["state"] == "ready" and not record["token_hash"]
            )
            public_days: list[dict[str, Any]] = []
            result["days"] = public_days
            for item in record["days"]:
                job = self.manager.get(item["job_id"]) if item["job_id"] else None
                current = {
                    "date": item["date"],
                    "state": item["state"],
                    "has_inputs": bool(item["inputs"]),
                    "job_id": item["job_id"],
                    "attempts": len(item["attempts"]),
                }
                if job and item["state"] != "succeeded":
                    current.update(
                        state=job.state,
                        error=job.error,
                        issues=job.issues,
                        downloads={"exceptions": f"{self.public_path}/api/shared/jobs/{job.job_id}/exceptions"}
                        if "exceptions" in job.files and record.get("shared_ref")
                        else {},
                        received=sorted(job.collection.get("artifacts", {})),
                        **self.collector.progress(job),
                        can_recover=job.state in {"failed", "cancelled"}
                        and {"I1", "I2", "I3", "I4"}.issubset(job.collection.get("artifacts", {}))
                        and (
                            "evidence" in job.collection.get("artifacts", {})
                            or bool(job.collection.get("reused_from"))
                        ),
                    )
                    if job.state in {"failed", "cancelled"} and record["state"] != "paused":
                        self.pause(record, job.error or "当前日期失败，请查看异常并继续")
                        result.update(state="paused", error=record["error"])
                public_days.append(current)
            result["downloads"] = {
                key: f"{self.public_path}/api/batches/{record['batch_id']}/files/{key}"
                for key in record["files"]
                if record["state"] == "succeeded"
            }
            return result
