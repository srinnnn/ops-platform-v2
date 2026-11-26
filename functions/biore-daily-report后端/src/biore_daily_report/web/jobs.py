from __future__ import annotations

import json
import threading
import uuid
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

from ..adapters.audit.json_store import write_json_atomic
from ..adapters.audit.ledger_store import LedgerStore
from ..application.pipeline import run_pipeline
from ..application.result_service import RunResult
from ..core.models import Issue, RunStatus, Severity

PipelineRunner = Callable[[date, Path, Path, Path, Path | None], RunResult]


class SubmissionConflict(ValueError):
    pass


@dataclass
class JobRecord:
    job_id: str
    report_date: date
    state: str
    created_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None
    run_status: RunStatus | None = None
    issues: list[dict[str, Any]] = field(default_factory=list)
    files: dict[str, str] = field(default_factory=dict)
    error: str | None = None
    owner_id: str | None = None
    collection: dict[str, Any] = field(default_factory=dict)
    batch_id: str | None = None
    dictionary: dict[str, Any] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["report_date"] = self.report_date.isoformat()
        for key in ("created_at", "started_at", "finished_at"):
            value = payload[key]
            payload[key] = value.isoformat() if value is not None else None
        payload["run_status"] = self.run_status.value if self.run_status else None
        return payload

    @classmethod
    def from_json(cls, payload: dict[str, Any]) -> JobRecord:
        return cls(
            job_id=str(payload["job_id"]),
            report_date=date.fromisoformat(str(payload["report_date"])),
            state=str(payload["state"]),
            created_at=datetime.fromisoformat(str(payload["created_at"])),
            started_at=(
                datetime.fromisoformat(str(payload["started_at"]))
                if payload.get("started_at")
                else None
            ),
            finished_at=(
                datetime.fromisoformat(str(payload["finished_at"]))
                if payload.get("finished_at")
                else None
            ),
            run_status=(
                RunStatus(str(payload["run_status"])) if payload.get("run_status") else None
            ),
            issues=list(payload.get("issues", [])),
            files={str(key): str(value) for key, value in payload.get("files", {}).items()},
            error=str(payload["error"]) if payload.get("error") else None,
            owner_id=payload.get("owner_id"),
            collection=dict(payload.get("collection", {})),
            batch_id=payload.get("batch_id"),
            dictionary=dict(payload.get("dictionary", {})),
        )


class JobManager:
    """串行执行表格任务，将用户可见状态与任务文件一同持久化。"""

    def __init__(self, data_root: Path, runner: PipelineRunner | None = None) -> None:
        self.data_root = data_root.resolve()
        self.data_root.mkdir(parents=True, exist_ok=True)
        self.store = LedgerStore(self.data_root)
        self._runner = runner or run_pipeline
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="biore-report")
        self._lock = threading.RLock()
        self._records: dict[str, JobRecord] = {}
        self._futures: dict[str, Future[None]] = {}
        self.listeners: list[Callable[[JobRecord], None]] = []
        self._load_records()

    def new_job_id(self) -> str:
        return uuid.uuid4().hex

    def job_dir(self, job_id: str) -> Path:
        if not job_id or any(character not in "0123456789abcdef" for character in job_id):
            raise ValueError("无效任务编号")
        target = (self.data_root / job_id).resolve()
        if target.parent != self.data_root:
            raise ValueError("任务目录越界")
        return target

    def submit(
        self,
        job_id: str,
        report_date: date,
        template: Path,
        input_dir: Path,
        page_input: Path,
        owner_id: str | None = None,
        *,
        batch_id: str | None = None,
    ) -> JobRecord:
        record = JobRecord(
            job_id=job_id,
            report_date=report_date,
            state="queued",
            created_at=datetime.now().astimezone(),
            owner_id=owner_id,
            batch_id=batch_id,
        )
        with self._lock:
            if job_id in self._records:
                raise ValueError("任务编号已存在")
            self._records[job_id] = record
            self._persist(record)
            self._futures[job_id] = self._executor.submit(
                self._execute, job_id, report_date, template, input_dir, page_input
            )
        return record

    def submit_upload(
        self,
        report_date: date,
        owner: str,
        staged: Path,
        page_name: str,
        key: str | None,
        fingerprint: str | None,
        admission: Callable[[None], None] | None,
        dictionary_report: str | None = None,
    ) -> JobRecord:
        """Claim a retry key and its initial job in the same ledger transaction."""
        with self._lock:
            directory = None
            try:
                with self.store.connection() as db:
                    db.execute("BEGIN IMMEDIATE")
                    if key is not None:
                        receipt = db.execute(
                            "SELECT job_id, fingerprint FROM run_submissions "
                            "WHERE owner_id=? AND request_key=?",
                            (owner, key),
                        ).fetchone()
                        if receipt:
                            if receipt[1] != fingerprint:
                                raise SubmissionConflict("同一提交标识已用于其他日报输入")
                            row = db.execute(
                                "SELECT payload FROM documents WHERE scope='jobs' AND key=?",
                                (receipt[0],),
                            ).fetchone()
                            if row is None:
                                raise RuntimeError("日报提交记录缺少任务")
                            return JobRecord.from_json(json.loads(row[0]))
                    if admission:
                        admission(None)
                    job_id = self.new_job_id()
                    record = JobRecord(
                        job_id, report_date, "awaiting_dictionary" if dictionary_report is not None else "queued",
                        datetime.now().astimezone(), owner_id=owner,
                        dictionary={"report": dictionary_report, "page_name": page_name}
                        if dictionary_report is not None else {},
                    )
                    target = self.job_dir(job_id)
                    target.mkdir()
                    directory = target
                    uploads = target / "uploads"
                    staged.rename(uploads)
                    db.execute(
                        "INSERT INTO documents VALUES ('jobs', ?, ?, ?)",
                        (
                            job_id,
                            json.dumps(record.to_json(), ensure_ascii=False),
                            datetime.now(UTC).isoformat(),
                        ),
                    )
                    if key is not None:
                        db.execute(
                            "INSERT INTO run_submissions VALUES (?, ?, ?, ?)",
                            (owner, key, job_id, fingerprint),
                        )
            except BaseException:
                if directory is not None:
                    moved = directory / "uploads"
                    if moved.exists():
                        moved.rename(staged)
                    directory.rmdir()
                raise
            self._records[job_id] = record
            if dictionary_report is not None:
                return record
            self._futures[job_id] = self._executor.submit(
                self._execute,
                job_id,
                report_date,
                uploads / "template.xlsx",
                uploads / "inputs",
                uploads / page_name,
            )
            return record

    def queue_dictionary_job(self, job_id: str, snapshot: dict) -> JobRecord:
        with self._lock:
            record = self._records[job_id]
            if record.state != "awaiting_dictionary":
                return record
            self._update(job_id, state="queued", error=None, dictionary=snapshot)
            uploads = self.job_dir(job_id) / "uploads"
            self._futures[job_id] = self._executor.submit(
                self._execute, job_id, record.report_date, uploads / "template.xlsx",
                uploads / "inputs", uploads / snapshot["page_name"],
            )
            return record

    def reserve_collection(
        self,
        job_id: str,
        report_date: date,
        owner_id: str,
        collection: dict[str, Any],
    ) -> JobRecord:
        with self._lock:
            if job_id in self._records:
                raise ValueError("任务编号已存在")
            record = JobRecord(
                job_id,
                report_date,
                "awaiting_login",
                datetime.now().astimezone(),
                owner_id=owner_id,
                collection=collection,
                batch_id=collection.get("batch_id"),
            )
            self._records[job_id] = record
            self._persist(record)
            return record

    def update_collection(self, job_id: str, **changes: Any) -> None:
        self._update(job_id, **changes)

    def start_collected(self, job_id: str) -> None:
        with self._lock:
            record = self._records[job_id]
            if record.state != "validating":
                raise ValueError("当前任务不能进入制作")
            root = self.job_dir(job_id)
            record.state = "queued"
            record.collection["token_hash"] = ""
            self._persist(record)
            self._futures[job_id] = self._executor.submit(
                self._execute,
                job_id,
                record.report_date,
                root / "uploads/template.xlsx",
                root / "uploads/inputs",
                root / "uploads/pages.json",
            )

    def get(self, job_id: str) -> JobRecord | None:
        with self._lock:
            return self._records.get(job_id)

    def list(self) -> list[JobRecord]:
        with self._lock:
            return sorted(self._records.values(), key=lambda item: item.created_at, reverse=True)

    def metrics_snapshot(self) -> tuple[datetime, dict[str, dict[str, Any]], set[str]]:
        with self._lock:
            records = self.store.all("jobs")
            active = {job_id for job_id, future in self._futures.items() if future.running()}
            return datetime.now().astimezone(), records, active

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=False)

    def enqueue(self, operation: Callable[[], None]) -> Future[None]:
        """Batch finalization shares the same serial spreadsheet executor."""
        return self._executor.submit(operation)

    def _execute(
        self,
        job_id: str,
        report_date: date,
        template: Path,
        input_dir: Path,
        page_input: Path,
    ) -> None:
        self._update(job_id, state="running", started_at=datetime.now().astimezone())
        try:
            output_root = self.job_dir(job_id) / "output"
            from ..application.task_dictionary import current_aliases
            context_token = current_aliases.set(self._records[job_id].dictionary.get("aliases", {}))
            try:
                result = self._runner(report_date, template, input_dir, output_root, page_input)
            finally:
                current_aliases.reset(context_token)
            files = {
                "exceptions": str(result.exception_path.resolve()),
                "manifest": str(result.manifest_path.resolve()),
            }
            if result.report_path is not None:
                files["report"] = str(result.report_path.resolve())
            state = "succeeded" if result.status != RunStatus.FAILED else "failed"
            self._update(
                job_id,
                state=state,
                finished_at=datetime.now().astimezone(),
                run_status=result.status,
                issues=[issue.model_dump(mode="json") for issue in result.issues],
                files=files,
            )
        except Exception as exc:
            issue = Issue(code="WEB_JOB_FAILED", severity=Severity.ERROR, message=str(exc))
            self._update(
                job_id,
                state="failed",
                finished_at=datetime.now().astimezone(),
                run_status=RunStatus.FAILED,
                issues=[issue.model_dump(mode="json")],
                error=str(exc),
            )
        record = self.get(job_id)
        assert record is not None
        for listener in self.listeners:
            listener(record)

    def _update(self, job_id: str, **changes: Any) -> None:
        with self._lock:
            record = self._records[job_id]
            for name, value in changes.items():
                setattr(record, name, value)
            self._persist(record)

    def _persist(self, record: JobRecord) -> None:
        directory = self.job_dir(record.job_id)
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / "job.json"
        self.store.save(
            "jobs",
            record.job_id,
            record.to_json(),
            mirror=lambda: write_json_atomic(target, record.to_json()),
        )

    def _load_records(self) -> None:
        payloads = self.store.all("jobs")
        for path in self.data_root.glob("*/job.json"):
            if path.parent.name not in payloads:
                try:
                    payload = self.store.load("jobs", path.parent.name, path)
                    if payload:
                        payloads[path.parent.name] = payload
                except (OSError, ValueError, TypeError):
                    continue
        for payload in payloads.values():
            try:
                record = JobRecord.from_json(payload)
            except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
                continue
            if record.dictionary and record.state in {"queued", "running"}:
                record.state = "awaiting_dictionary"
                record.error = "服务重启，请沿原任务核对已固定字典后继续"
                self._persist(record)
            elif record.state in {"queued", "running", "validating", "collecting", "awaiting_login"}:
                record.state = "failed"
                record.run_status = RunStatus.FAILED
                record.finished_at = datetime.now().astimezone()
                record.error = "服务重启，原任务未完成"
                record.collection["token_hash"] = ""
                record.issues.append(
                    Issue(
                        code="WEB_JOB_INTERRUPTED",
                        severity=Severity.ERROR,
                        message="服务重启，原任务未完成，请重新提交",
                    ).model_dump(mode="json")
                )
                self._persist(record)
            self._records[record.job_id] = record
