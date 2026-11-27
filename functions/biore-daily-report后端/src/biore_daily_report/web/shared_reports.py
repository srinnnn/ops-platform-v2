"""One shared shop ledger, immutable publications, optimistic writes and archived inputs."""

from __future__ import annotations

import copy
import hashlib
import json
import secrets
import shutil
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zipfile import ZIP_DEFLATED, ZipFile

import yaml
from fastapi import HTTPException

from ..adapters.audit.exception_writer import write_exception_workbook
from ..adapters.excel.continuation_archive import read_continuation, restore_continuation
from ..adapters.excel.page_supplement import supplement_workbook
from ..adapters.excel.semantic_snapshot import mail_readiness, semantic_snapshot
from ..adapters.excel.weekly_report import add_weekly_views
from ..adapters.readers.page_input_reader import read_page_input
from ..adapters.readers.page_json_reader import deferred_policy, metric_number
from ..application.business_experience import failure_notice
from ..application.continuous_report import (
    dates_between,
    imported_snapshots,
    inspect_import,
    project_cumulative,
    seed_previous_month_day,
    validate_new_month,
    workbook_headers,
    workbook_number_formats,
)
from ..application.pending_issues import blocks_next, business_issue_policy
from ..application.pipeline import CONFIG_ROOT
from ..application.range_report import (
    calculation_fingerprint,
    date_snapshot,
    file_hash,
    validate_range_template,
    verify_range_result,
    write_json_atomic,
)
from ..core.issue_scope import is_out_of_scope_legacy_issue
from ..core.models import Issue
from .batches import BatchService
from .jobs import JobRecord
from .maintenance import MaintenanceService


def yesterday() -> date:
    # Business dates use present-day Shanghai time (UTC+8); Windows need not install tzdata.
    return datetime.now(timezone(timedelta(hours=8))).date() - timedelta(days=1)


class SharedReportService:
    def __init__(
        self,
        batches: BatchService,
        *,
        month_validator: Callable[[Path, Path, str], None] = validate_new_month,
    ) -> None:
        self.batches = batches
        self.lock = batches.lock
        self.month_validator = month_validator
        self.root = batches.manager.data_root / "shared" / "biore"
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "latest.json"
        self.index: dict[str, Any] = batches.manager.store.load("shared", "biore", self.path) or {
            "revision": 0,
            "shop_id": batches.collector.config.get("shop_id"),
            "days": {},
            "months": {},
            "headers": {},
            "publications": [],
            "active_batch": None,
            "operator": None,
            "audit": [],
        }
        if self.index["shop_id"] != batches.collector.config.get("shop_id"):
            raise ValueError("共享日报绑定店铺变化，禁止加载其他店铺数据")
        self.maintenance = MaintenanceService(self)
        self.features = yaml.safe_load((CONFIG_ROOT / "refactor.yaml").read_text("utf-8"))
        batches.template_provider = self.template_for
        batches.day_publisher = self.publish_day
        batches.shared_finalizer = self.finalize
        batches.admission = self.admit
        batches.dependency_checker = self.check_pending_dependencies
        batches.collector.shared_admission = self.admit_collection
        # If a crash occurred between atomic publication and batch checkpoint persistence,
        # the published ledger wins. Never recalculate or republish that date on restart.
        active = self.active()
        if active:
            for item in active["days"]:
                saved = self.index["days"].get(item["date"])
                if saved and saved.get("job_id") in item["attempts"]:
                    item.update(
                        state="succeeded",
                        snapshot=saved["snapshot"],
                        inputs=saved["inputs"],
                        job_id=saved["job_id"],
                    )
                    active["checkpoint"] = saved["source"]
                    active["checkpoint_sha256"] = saved["source_sha256"]
            self.batches._save(active)

    def _save(self, state: dict[str, Any], action: str, actor: str) -> None:
        state["revision"] = self.index["revision"] + 1
        state["operator"] = actor
        state["audit"].append(
            {
                "action": action,
                "operator": actor,
                "at": datetime.now(UTC).isoformat(),
                "revision": state["revision"],
            }
        )
        self.batches.manager.store.save(
            "shared", "biore", state, mirror=lambda: write_json_atomic(self.path, state)
        )
        self.index = state

    def _check(self, revision: int) -> None:
        if revision != self.index["revision"]:
            raise HTTPException(409, "共享日报已更新，请刷新后重试")

    def active(self) -> dict[str, Any] | None:
        key = self.index["active_batch"]
        return self.batches.records.get(key) if key else None

    def _busy(self) -> bool:
        record = self.active()
        if not record:
            return False
        if record["state"] not in {"paused", "succeeded", "awaiting_inputs"} and not (
            record["state"] == "ready" and not record["token_hash"]
        ):
            return True
        return any(
            (job := self.batches.manager.get(item["job_id"])) is not None
            and job.state in {"queued", "running", "validating"}
            for item in record["days"]
            if item["job_id"]
        )

    def admit(self, record: dict[str, Any]) -> None:
        active = self.active()
        if self._busy() and active and active["batch_id"] != record["batch_id"]:
            raise HTTPException(409, "共享日报正在执行，请稍后再试")

    def admit_collection(self, batch_id: str | None) -> None:
        active = self.active()
        if self._busy() and active and active["batch_id"] != batch_id:
            raise HTTPException(409, "共享日报正在执行，请稍后再试")

    def preview(self, source: Path, actor: str) -> dict[str, Any]:
        with self.lock:
            if self._busy():
                raise HTTPException(409, "运行中禁止更换基准")
            portable = read_continuation(source, self.index["shop_id"])
            if portable is not None:
                return self._preview_master(source, actor, portable)
            result = inspect_import(source)
            month = result["month"]
            snapshots = imported_snapshots(source, result["completed_dates"])
            labels = workbook_headers(source)
            if self.index["headers"] and labels != self.index["headers"]:
                raise ValueError("累计总表字段结构不兼容，请核对模板")
            old = {d: r["snapshot"] for d, r in self.index["days"].items() if d.startswith(month)}
            changes = sorted(
                d
                for d in old.keys() | snapshots.keys()
                if d not in old
                or d not in snapshots
                or any(snapshots[d].get(key) != value for key, value in old[d].items())
            )
            token = secrets.token_hex(16)
            directory = self.root / "previews" / token
            directory.mkdir(parents=True)
            shutil.copyfile(source, directory / "original.xlsx")
            payload = {
                **result,
                "preview_id": token,
                "revision": self.index["revision"],
                "changed_dates": changes,
                "actor": actor,
                "sha256": file_hash(source),
                "created_at": datetime.now(UTC).isoformat(),
                "headers": labels,
                "snapshots": snapshots,
                "number_formats": workbook_number_formats(source),
            }
            write_json_atomic(directory / "preview.json", payload)
            return {k: v for k, v in payload.items() if k not in {"snapshots", "headers", "actor"}}

    def _preview_master(self, source: Path, actor: str, portable: dict[str, Any]) -> dict[str, Any]:
        key = secrets.token_hex(16)
        directory = self.root / "previews" / key
        restored = restore_continuation(portable, directory / "restored")
        if not restored["days"] or not restored["months"]:
            raise ValueError("总表没有已完成日报")
        for month, record in restored["months"].items():
            path = Path(record["path"])
            if file_hash(path) != record["sha256"]:
                raise ValueError("总表月度模板哈希变化")
            expected = {
                d: r["snapshot"] for d, r in restored["days"].items() if d.startswith(month)
            }
            if expected:
                actual = imported_snapshots(path, list(expected))
                for day, sheets in expected.items():
                    for name, saved in sheets.items():
                        received = actual[day][name]
                        if name == "__fields__":
                            if saved != received:
                                raise ValueError(f"总表月度模板与每日指标身份不一致：{day}")
                            continue
                        width = max(len(saved), len(received))
                        for index in range(width):
                            before = saved[index] if index < len(saved) else None
                            after = received[index] if index < len(received) else None
                            if before != after:
                                raise ValueError(
                                    f"总表月度模板与每日记录不一致：{day} {name} 第{index + 1}列"
                                )
        old = self.index["days"]
        days = restored["days"]
        first, last = min(days), max(days)
        payload = {
            "kind": "master",
            "preview_id": key,
            "revision": self.index["revision"],
            "actor": actor,
            "sha256": file_hash(source),
            "created_at": datetime.now(UTC).isoformat(),
            "month": max(restored["months"]),
            "months": sorted(restored["months"]),
            "through_date": self._through(restored),
            "latest_date": last,
            "completed_dates": sorted(days),
            "missing_dates": [
                d.isoformat()
                for d in dates_between(
                    date.fromisoformat(first[:7] + "-01"), date.fromisoformat(last)
                )
                if d.isoformat() not in days
            ],
            "changed_dates": sorted(
                d
                for d in old.keys() | days.keys()
                if old.get(d, {}).get("snapshot") != days.get(d, {}).get("snapshot")
            ),
            "restored": restored,
        }
        shutil.copyfile(source, directory / "original.xlsx")
        write_json_atomic(directory / "preview.json", payload)
        return {k: v for k, v in payload.items() if k not in {"restored", "actor"}}

    def _id_path(self, kind: str, key: str) -> Path:
        if len(key) != 32 or any(c not in "0123456789abcdef" for c in key):
            raise HTTPException(404, "记录不存在")
        return self.root / kind / key

    def confirm(self, key: str, revision: int, actor: str) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            if self._busy():
                raise HTTPException(409, "运行中禁止更换基准")
            directory = self._id_path("previews", key)
            preview = json.loads((directory / "preview.json").read_text(encoding="utf-8"))
            source = directory / "original.xlsx"
            if preview["actor"] != actor or preview["revision"] != revision:
                raise HTTPException(409, "预览归属或版本已过期，请重新预览")
            if (datetime.now(UTC) - datetime.fromisoformat(preview["created_at"])) > timedelta(
                hours=2
            ):
                raise HTTPException(409, "预览已过期，请重新上传")
            if file_hash(source) != preview["sha256"]:
                raise ValueError("上传原件哈希变化")
            state = copy.deepcopy(self.index)
            if preview.get("kind") == "master":
                state.update(preview["restored"])
                state["active_batch"] = None
                # Republish each restored month so all month downloads have local frozen URLs.
                # Commit only once, after every file has been prepared.
                for month in sorted(state["months"]):
                    self._publication(
                        state,
                        month,
                        Path(state["months"][month]["path"]),
                        actor,
                        "import_master",
                        commit=False,
                    )
                self._save(state, "import_master", actor)
                return self.status()
            month = preview["month"]
            existing_start = min(state["months"], default=month)
            if state["months"] and month not in state["months"]:
                # Explicit imports can add the immediately preceding or following month only.
                keys = sorted([*state["months"], month])
                for a, b in zip(keys, keys[1:], strict=False):
                    last = date.fromisoformat(a + "-01")
                    next_month = (last.replace(day=28) + timedelta(days=4)).replace(day=1)
                    if next_month.strftime("%Y-%m") != b:
                        raise ValueError("导入月份不连续，请先导入缺失月份")
            state["days"] = {d: r for d, r in state["days"].items() if not d.startswith(month)}
            for day, snapshot in preview["snapshots"].items():
                state["days"][day] = {
                    "snapshot": snapshot,
                    "provenance": "uploaded_report",
                    "independently_recalculable": False,
                    "version": key,
                    "source": str(source),
                    "source_sha256": preview["sha256"],
                    "inputs": None,
                    "status": "current",
                }
            state["headers"] = preview["headers"]
            state["number_formats"] = preview["number_formats"]
            state["months"][month] = {
                "path": str(source),
                "sha256": file_hash(source),
                "status": "current",
                "stock_snapshot_date": None,
            }
            if preview["changed_dates"] or month < existing_start:
                for other in state["months"]:
                    if other > month:
                        state["months"][other]["status"] = "needs_rebuild"
                for day, item in state["days"].items():
                    if day[:7] > month:
                        item["status"] = "needs_rebuild"
            state["active_batch"] = None
            self._publication(state, month, source, actor, "import")
            return self.status()

    def _publication(
        self,
        state: dict[str, Any],
        month: str,
        source: Path,
        actor: str,
        action: str,
        *,
        commit: bool = True,
    ) -> None:
        key = secrets.token_hex(16)
        directory = self.root / "versions" / key
        directory.mkdir(parents=True)
        target = directory / f"碧柔日报_{month}.xlsx"
        shutil.copyfile(source, target)
        if self.features.get("weekly_export"):
            changed = add_weekly_views(target, state["days"])
            if changed:
                from ..adapters.excel.excel_recalculator import recalculate_workbook
                from ..adapters.excel.formula_cache import validate_formula_caches

                recalculate_workbook(target)
                validate_formula_caches(target)
                verify_range_result(
                    target,
                    {d: r["snapshot"] for d, r in state["days"].items() if d.startswith(month)},
                    allow_registered_blank_repairs=True,
                )
        state["months"][month].update(path=str(target), sha256=file_hash(target), version=key)
        cumulative = directory / "碧柔累计总表.xlsx"
        project_cumulative(
            cumulative,
            state["days"],
            state["headers"],
            state.get("number_formats"),
            continuation=state,
        )
        presentation = directory / "碧柔分月日报.zip"
        with ZipFile(presentation, "w", ZIP_DEFLATED) as archive:
            for label, entry in sorted(state["months"].items()):
                path = Path(entry["path"])
                if file_hash(path) != entry["sha256"]:
                    raise ValueError("分月日报归档哈希变化")
                suffix = "_待重建" if entry["status"] == "needs_rebuild" else ""
                archive.write(path, f"碧柔日报_{label}{suffix}.xlsx")
        publication = {
            "version": key,
            "month": month,
            "report": str(target),
            "cumulative": str(cumulative),
            "presentation": str(presentation),
            "report_sha256": file_hash(target),
            "cumulative_sha256": file_hash(cumulative),
            "presentation_sha256": file_hash(presentation),
            "operator": actor,
            "at": datetime.now(UTC).isoformat(),
            "through_date": self._through(state),
            "weekly_export": bool(self.features.get("weekly_export")),
            "mail": mail_readiness(
                target,
                date.fromisoformat(max(state["days"])),
                any(
                    record.get("catalog_pending")
                    or any(i.get("pending") for i in record.get("issues", []))
                    for record in state["days"].values()
                ),
            ),
        }
        state["publications"].append(publication)
        write_json_atomic(
            directory / "manifest.json",
            {**publication, "days": state["days"], "months": state["months"]},
        )
        # Publication files and manifest are complete before the one atomic pointer update.
        if commit:
            self._save(state, action, actor)

    @staticmethod
    def _through(state: dict[str, Any]) -> str | None:
        if not state["days"]:
            return None
        first = date.fromisoformat(min(state["months"]) + "-01")
        result = None
        while first.isoformat() in state["days"]:
            result = first.isoformat()
            first += timedelta(days=1)
        return result

    def status(self) -> dict[str, Any]:
        with self.lock:
            state = self.index
            active = self.active()
            if active:
                batch_payload = self.batches.payload(active)
            else:
                batch_payload = None
            through = self._through(state)
            start = date.fromisoformat(min(state["months"]) + "-01") if state["months"] else None
            latest_day = max(state["days"], default="")
            gaps = (
                [
                    d.isoformat()
                    for d in dates_between(start, date.fromisoformat(latest_day))
                    if d.isoformat() not in state["days"]
                ]
                if start and latest_day
                else []
            )
            pending = (
                [
                    d.isoformat()
                    for d in dates_between(start, yesterday())
                    if d.isoformat() not in state["days"]
                ]
                if start
                else []
            )
            versions = [
                {k: v for k, v in item.items() if k not in {"report", "cumulative", "presentation"}}
                for item in reversed(state["publications"])
            ]
            latest = state["publications"][-1] if state["publications"] else None
            month = latest["month"] if latest else None
            return {
                "revision": state["revision"],
                "initialized": bool(state["days"]),
                "through_date": through,
                "latest_date": latest_day or None,
                "missing_dates": gaps,
                "pending_dates": pending,
                "pending_metrics": self.pending_metrics(),
                "pending_issues": self.pending_issues(),
                "business_issues": self.maintenance.business_issues(),
                "notice": failure_notice(active.get("error"))
                if active and active.get("error")
                else None,
                "catalog_version": self.index.get("catalog", {}).get("version"),
                "catalog_pending_impact": self.index.get("catalog_pending_impact"),
                "features": {
                    "weekly_export": bool(self.features.get("weekly_export")),
                    "unified_catalog": True,
                    "ledger": "sqlite",
                },
                "automatic_recovery": self._can_auto_recover(active),
                "default_start": pending[0] if pending else None,
                "default_end": yesterday().isoformat(),
                "download_month": month,
                "operator": state["operator"],
                "state": active["state"] if active else "idle",
                "workflow": batch_payload,
                "months": {
                    k: {f: v for f, v in m.items() if f != "path"}
                    for k, m in state["months"].items()
                },
                "versions": versions,
                "audit": state["audit"],
                "downloads": {
                    "cumulative": f"{self.batches.public_path}/api/shared/versions/{latest['version']}/cumulative"
                    if latest
                    else None,
                    "month": (
                        f"{self.batches.public_path}/api/shared/versions/{latest['version']}/presentation"
                        if latest and latest.get("presentation")
                        else f"{self.batches.public_path}/api/shared/versions/{latest['version']}/report"
                    )
                    if latest
                    else None,
                },
            }

    def start(
        self,
        revision: int,
        end: date,
        actor: str,
        mode: str,
        rebuild: bool = False,
        *,
        activate: bool = True,
        repair_from: date | None = None,
    ) -> dict[str, Any]:
        if self.batches.file_only:
            self.batches.check_mode(mode)
        with self.lock:
            self._check(revision)
            if self._busy():
                raise HTTPException(409, "共享日报正在执行")
            if not self.index["days"]:
                raise ValueError("请先导入已核对日报")
            if any(
                job.state in {"queued", "running", "validating", "collecting", "awaiting_login"}
                for job in self.batches.manager.list()
            ):
                raise HTTPException(409, "店铺有其他任务尚未退出，请稍后开始共享流程")
            if end > yesterday():
                raise ValueError("截止日不能晚于上海时间昨天")
            dirty = sorted(
                m for m, item in self.index["months"].items() if item["status"] == "needs_rebuild"
            )
            if dirty and not rebuild:
                raise HTTPException(409, "相关月份待重建，请先点击重建")
            state = copy.deepcopy(self.index)
            if rebuild:
                if not dirty:
                    raise ValueError("没有待重建月份")
                threshold = repair_from.isoformat() if repair_from else dirty[0] + "-01"
                if repair_from and repair_from.strftime("%Y-%m") != dirty[0]:
                    raise ValueError("必须从最早受影响月份修复")
                rebuild_days = {d: r for d, r in state["days"].items() if d >= threshold}
                if rebuild_days and end.isoformat() < max(rebuild_days):
                    raise ValueError("重建截止日须覆盖受影响的已完成日期")
                for day in rebuild_days:
                    del state["days"][day]
                if repair_from:
                    previous_day = (repair_from - timedelta(days=1)).isoformat()
                    previous = state["days"].get(previous_day)
                    if previous and previous_day[:7] == threshold[:7]:
                        source = Path(previous["source"])
                        if file_hash(source) != previous["source_sha256"]:
                            raise ValueError("修复前一日归档哈希变化")
                        state["months"][threshold[:7]].update(
                            path=str(source), sha256=previous["source_sha256"], status="current"
                        )
                if threshold.endswith("-01") and threshold in rebuild_days:
                    # The original month-opening template is preferable to regenerating
                    # it from an old month whose historical formulas may be unsafe.
                    manifest_path = rebuild_days[threshold].get("run_manifest")
                    if manifest_path and Path(manifest_path).is_file():
                        manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
                        template_path = manifest.get("inputs", {}).get("template")
                        template_hash = manifest.get("input_hashes", {}).get("template")
                        if template_path and template_hash and Path(template_path).is_file():
                            if file_hash(Path(template_path)) != template_hash:
                                raise ValueError("原月初模板哈希变化，请核对归档")
                            validate_range_template(
                                Path(template_path), [date.fromisoformat(threshold)]
                            )
                            state["months"][threshold[:7]].update(
                                path=str(template_path), sha256=template_hash, status="current"
                            )
            self.check_pending_dependencies(end, excluded=set(rebuild_days) if rebuild else None)
            start = date.fromisoformat(min(state["months"]) + "-01")
            pending = [d for d in dates_between(start, end) if d.isoformat() not in state["days"]]
            if not pending:
                raise ValueError("截止日范围内没有待补日期")
            # All older month data must be repaired before any later month continues.
            first = pending[0]
            template = self._month_template(state, first.strftime("%Y-%m"))
            validate_range_template(template, [first])
            active = self.active()
            if active and active["state"] != "succeeded":
                if any(
                    (job := self.batches.manager.get(x["job_id"])) is not None
                    and job.state in {"queued", "running"}
                    for x in active["days"]
                    if x["job_id"]
                ):
                    raise HTTPException(409, "旧流程正在退出，请稍后重试")
                self.batches.pause(active)
            record = self.batches.create(first, first, actor, template, mode)
            record["shared_ref"] = "biore"
            record["end_date"] = end.isoformat()
            record["days"] = [
                {
                    "date": d.isoformat(),
                    "state": "pending",
                    "inputs": None,
                    "attempts": [],
                    "snapshot": None,
                    "job_id": None,
                }
                for d in pending
            ]
            # Reuse archived valid inputs from prior attempts, including failed/restarted runs.
            for item in record["days"]:
                if rebuild and item["date"] in rebuild_days:
                    item["inputs"] = rebuild_days[item["date"]]["inputs"]
                if active:
                    prior = next((x for x in active["days"] if x["date"] == item["date"]), None)
                    if prior and prior.get("inputs"):
                        item["inputs"] = copy.deepcopy(prior["inputs"])
            state["active_batch"] = record["batch_id"]
            self.batches._save(record)
            self._save(state, "rebuild" if rebuild else "start", actor)
            return self.resume(self.index["revision"], actor) if activate else self.status()

    def _recovery_source(self, day: date | None = None) -> JobRecord:
        record = self.active()
        if not record or self._busy():
            raise HTTPException(409, "请先暂停当前流程再恢复")
        pending = next((d for d in record["days"] if d["state"] != "succeeded"), None)
        if not pending or (day and pending["date"] != day.isoformat()):
            raise HTTPException(409, "待恢复日期已变化，请刷新")
        job = self.batches.manager.get(pending["job_id"]) if pending.get("job_id") else None
        if not job or job.state not in {"failed", "cancelled"}:
            raise ValueError("没有可恢复的失败采集记录")
        visited = set()
        while "evidence" not in job.collection.get("artifacts", {}):
            visited.add(job.job_id)
            previous = self.batches.manager.get(job.collection.get("reused_from", ""))
            if (
                not previous
                or previous.job_id in visited
                or previous.report_date != job.report_date
            ):
                raise ValueError("恢复来源链不完整，请重新采集")
            job = previous
        if job.report_date.isoformat() in self.index["days"]:
            raise ValueError("已发布日期不允许通过补录覆盖")
        return job

    def recovery_info(self) -> dict[str, Any]:
        with self.lock:
            source = self._recovery_source()
            return {**self.batches.collector.diagnose(source), "revision": self.index["revision"]}

    def pending_metrics(self) -> list[dict[str, Any]]:
        result = []
        for day, saved in sorted(self.index["days"].items()):
            if not saved.get("pending_metrics"):
                continue
            temporary = JobRecord(
                saved.get("job_id", "pending"),
                date.fromisoformat(day),
                "succeeded",
                datetime.now(UTC),
                collection={"validation": {"state": "warning", "errors": saved["pending_metrics"]}},
            )
            context = self.batches.collector.validation_context(temporary)
            result.append({"date": day, "errors": context["errors"]})
        return result

    def check_pending_dependencies(self, target: date, *, excluded: set[str] | None = None) -> None:
        policy = deferred_policy()
        required = set(policy["next_report_dependencies"])
        required.update(k for k, v in policy["fields"].items() if v.get("required_before_next"))
        for day, saved in self.index["days"].items():
            if day in (excluded or set()):
                continue
            blocking = [p for p in saved.get("pending_metrics", []) if p["field"] in required]
            business_policy = business_issue_policy()
            blocking.extend(
                {"label": p["pending"]["label"]}
                for p in saved.get("issues", [])
                if p.get("pending")
                and not is_out_of_scope_legacy_issue(p)
                and blocks_next(p["pending"], business_policy.get(p["pending"].get("kind"), {}))
            )
            if day < target.isoformat() and blocking:
                names = "、".join(p["label"] for p in blocking)
                raise HTTPException(409, f"请先处理{day}的{names}，该数据影响下一期计算。")

    def exception_file(self, job_id: str) -> Path:
        with self.lock:
            allowed = {saved.get("job_id") for saved in self.index["days"].values()}
            allowed.update(
                saved.get("job_id") for saved in self.index.get("issue_backlog", {}).values()
            )
            active = self.active()
            if active:
                allowed.update(attempt for item in active["days"] for attempt in item["attempts"])
            job = self.batches.manager.get(job_id) if job_id in allowed else None
            if not job or "exceptions" not in job.files:
                raise HTTPException(404, "异常清单不存在或不属于当前共享日报")
            path = Path(job.files["exceptions"]).resolve()
            if not path.is_relative_to(self.batches.manager.job_dir(job_id)) or not path.is_file():
                raise HTTPException(404, "异常清单文件不存在")
            return path

    def day_exception_file(self, day: date) -> Path:
        """Regenerate the list from the archived issues after a portable restore."""
        with self.lock:
            saved = self.index["days"].get(day.isoformat())
            if not saved or not saved.get("issues"):
                raise HTTPException(404, "该日期没有已归档异常")
            relevant = [i for i in saved["issues"] if not is_out_of_scope_legacy_issue(i)]
            if not relevant:
                raise HTTPException(404, "该日期没有范围内异常")
            payload = json.dumps(relevant, sort_keys=True, ensure_ascii=False)
            digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
            directory = self.root / "exception_lists"
            directory.mkdir(exist_ok=True)
            result = directory / f"{day.isoformat()}-{digest}.xlsx"
            if not result.exists():
                temporary = directory / (secrets.token_hex(16) + ".xlsx")
                try:
                    write_exception_workbook(
                        [Issue.model_validate(item) for item in relevant], temporary
                    )
                    temporary.replace(result)
                finally:
                    temporary.unlink(missing_ok=True)
            return result

    def pending_issues(self) -> list[dict[str, Any]]:
        result = []
        pending_days = {**self.index.get("issue_backlog", {}), **self.index["days"]}
        for day, saved in sorted(pending_days.items()):
            issues = [
                copy.deepcopy(issue)
                for issue in saved.get("issues", [])
                if issue.get("pending") and not is_out_of_scope_legacy_issue(issue)
            ]
            for issue in issues:
                pending = issue["pending"]
                policy = business_issue_policy().get(pending["kind"], {})
                pending["required_before_next"] = blocks_next(pending, policy)
                if pending.get("kind") == "unmapped_sku" and not pending["required_before_next"]:
                    for key in ("affected_outputs", "next_report_basis", "action"):
                        if key in policy:
                            pending[key] = policy[key]
            if issues:
                job_id = saved.get("job_id")
                job = self.batches.manager.get(job_id) if job_id else None
                result.append(
                    {
                        "date": day,
                        "issues": issues,
                        "published": True,
                        "job_id": job_id,
                        "can_recheck": day in self.index["days"],
                        "download": f"{self.batches.public_path}/api/shared/jobs/{job_id}/exceptions"
                        if job and "exceptions" in job.files
                        else f"{self.batches.public_path}/api/shared/days/{day}/exceptions"
                        if day in self.index["days"]
                        else None,
                    }
                )
        active = self.active()
        if active:
            for item in active["days"]:
                job = self.batches.manager.get(item["job_id"]) if item["job_id"] else None
                if job and job.state in {"failed", "cancelled"}:
                    issues = [issue for issue in job.issues if issue.get("severity") == "error"]
                    if issues or job.error:
                        result.append(
                            {
                                "date": item["date"],
                                "issues": issues,
                                "error": job.error,
                                "published": False,
                                "job_id": job.job_id,
                                "download": f"{self.batches.public_path}/api/shared/jobs/{job.job_id}/exceptions"
                                if "exceptions" in job.files
                                else None,
                            }
                        )
        return result

    def recheck_issues(self, revision: int, day: date, actor: str, basis: str) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            if self._busy():
                raise HTTPException(409, "请先等待当前任务完成或暂停")
            saved = self.index["days"].get(day.isoformat())
            if not saved or not any(
                issue.get("pending") and not is_out_of_scope_legacy_issue(issue)
                for issue in saved.get("issues", [])
            ):
                raise ValueError("该日期没有已生成日报的待处理业务异常")
            if not basis.strip():
                raise ValueError("请填写处理依据")
            affected = {d: item for d, item in self.index["days"].items() if d >= day.isoformat()}
            if any(not item.get("inputs") for item in affected.values()):
                raise ValueError("受影响日期缺少原始归档，需补齐原始输入后重算")
            if any(
                month < day.strftime("%Y-%m") and item["status"] == "needs_rebuild"
                for month, item in self.index["months"].items()
            ):
                raise ValueError("请先处理更早的待重建月份")
            state = copy.deepcopy(self.index)
            state.setdefault("issue_backlog", {}).update(
                {
                    d: copy.deepcopy(item)
                    for d, item in affected.items()
                    if any(
                        i.get("pending") and not is_out_of_scope_legacy_issue(i)
                        for i in item.get("issues", [])
                    )
                }
            )
            for month, item in state["months"].items():
                if month >= day.strftime("%Y-%m"):
                    item["status"] = "needs_rebuild"
            state.setdefault("issue_reviews", []).append(
                {
                    "date": day.isoformat(),
                    "operator": actor,
                    "basis": basis.strip(),
                    "at": datetime.now(UTC).isoformat(),
                }
            )
            self._save(state, "recheck_issues", actor)
            return self.start(
                self.index["revision"],
                date.fromisoformat(max(affected)),
                actor,
                "files",
                True,
                repair_from=day,
            )

    def supplement(
        self,
        revision: int,
        day: date,
        actor: str,
        values: dict[str, str],
        basis: str,
    ) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            if self._busy():
                raise HTTPException(409, "请等待当前日报任务完成或暂停后补录")
            saved = self.index["days"].get(day.isoformat())
            if not saved or not saved.get("pending_metrics"):
                raise ValueError("该日期没有待补录指标")
            fields = {item["field"] for item in saved["pending_metrics"]}
            if not values or set(values) - fields or not basis.strip():
                raise ValueError("请填写待补录指标的确认值和依据")
            for field, value in values.items():
                metric_number(field, value)
            if not saved.get("inputs"):
                raise ValueError("缺少归档来源，请上传已核对日报更正")
            for path, digest in saved["inputs"]["hashes"].items():
                if file_hash(Path(path)) != digest:
                    raise ValueError("归档输入哈希变化")
            month = day.strftime("%Y-%m")
            monthly = self.index["months"][month]
            original = Path(saved["source"])
            if file_hash(original) != saved["source_sha256"]:
                raise ValueError("原日报哈希变化")
            if file_hash(Path(monthly["path"])) != monthly["sha256"]:
                raise ValueError("月度日报哈希变化")
            root = self.root / "supplements" / secrets.token_hex(16)
            root.mkdir(parents=True)
            report = root / "month.xlsx"
            supplement_workbook(Path(monthly["path"]), report, day, values, basis, actor)
            daily = root / "day.xlsx"
            if saved["source_sha256"] == monthly["sha256"]:
                shutil.copyfile(report, daily)
            else:
                supplement_workbook(original, daily, day, values, basis, actor)
            expected = copy.deepcopy(
                {d: r["snapshot"] for d, r in self.index["days"].items() if d.startswith(month)}
            )
            for field, value in values.items():
                from openpyxl.utils.cell import column_index_from_string

                spec = deferred_policy()["fields"][field]
                expected[day.isoformat()][spec["sheet"]][
                    column_index_from_string(spec["column"]) - 1
                ] = float(value)
            verify_range_result(report, expected)
            verify_range_result(daily, {day.isoformat(): expected[day.isoformat()]})
            source_inputs = saved["inputs"]
            inputs = root / "inputs"
            shutil.copytree(source_inputs["directory"], inputs)
            page = root / "pages.json"
            payload = json.loads(Path(source_inputs["page"]).read_text("utf-8"))
            payload["metrics"].update(values)
            payload["pending_metrics"] = [
                p for p in payload.get("pending_metrics", []) if p["field"] not in values
            ]
            for snapshot in payload.get("snapshots", []):
                snapshot["values"].update(
                    {
                        k: v
                        for k, v in values.items()
                        if any(
                            p["field"] == k and p["source"] == snapshot["page_code"]
                            for p in saved["pending_metrics"]
                        )
                    }
                )
            page.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            read_page_input(page, day)
            for path in source_inputs["hashes"]:
                if (
                    Path(path).parent != Path(source_inputs["directory"])
                    and path != source_inputs["page"]
                ):
                    shutil.copyfile(path, root / Path(path).name)
            audit = {
                "report_date": day.isoformat(),
                "shop_id": self.index["shop_id"],
                "actor": actor,
                "at": datetime.now(UTC).isoformat(),
                "basis": basis,
                "values": values,
                "prior_report_sha256": saved["source_sha256"],
                "previous_corrections": saved.get("supplements", []),
            }
            write_json_atomic(root / "supplement.json", audit)
            state = copy.deepcopy(self.index)
            updated = state["days"][day.isoformat()]
            updated.update(
                snapshot=date_snapshot(daily, day),
                source=str(daily),
                source_sha256=file_hash(daily),
                pending_metrics=payload["pending_metrics"],
                version=secrets.token_hex(16),
                supplements=[*saved.get("supplements", []), audit],
            )
            holder: dict[str, Any] = {}
            self.batches._record_inputs(holder, inputs, page)
            holder["inputs"]["hashes"][str(root / "supplement.json")] = file_hash(
                root / "supplement.json"
            )
            updated["inputs"] = holder["inputs"]
            updated["issues"] = [
                issue
                for issue in updated.get("issues", [])
                if not (
                    issue.get("code") == "PAGE_METRIC_PENDING"
                    and any(str(issue.get("location", "")).endswith(field) for field in values)
                )
            ]
            old_manifest = (
                json.loads(Path(saved["run_manifest"]).read_text("utf-8"))
                if saved.get("run_manifest")
                else {}
            )
            old_manifest.update(
                issues=updated["issues"],
                supplements=updated["supplements"],
                status="completed_with_warnings" if updated["issues"] else "completed",
            )
            write_json_atomic(root / "run_manifest.json", old_manifest)
            updated["run_manifest"] = str(root / "run_manifest.json")
            self._publication(state, month, report, actor, "supplement_day")
            return self.status()

    def recover(
        self,
        revision: int,
        day: date,
        actor: str,
        mode: str,
        values: dict[str, str],
        basis: str,
    ) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            source = self._recovery_source(day)
            info = self.batches.collector.diagnose(source)
            errors = info["validation"]["errors"]
            if mode not in {"manual", "recollect", "defer"}:
                raise ValueError("恢复方式无效")
            eligible = {e["field"] for e in errors if e["kind"] == "missing"}
            if set(values) - eligible or (values and not basis.strip()):
                raise ValueError("只允许补录缺失指标，且必须填写确认依据")
            for field, value in values.items():
                metric_number(field, value)
            if mode == "manual" and any(e["field"] not in values for e in errors):
                raise ValueError("请补齐全部缺失指标；异常值需要重新采集")
            if mode == "defer" and any(
                e["kind"] != "missing" or e["field"] not in deferred_policy()["fields"]
                for e in errors
            ):
                raise ValueError("这些异常涉及本期必需数据，暂不能留空制作")
            sources = sorted({e["source"] for e in errors}) if mode == "recollect" else []
            if mode == "recollect" and not sources:
                raise ValueError("没有需要重新采集的异常页面，请重新校验归档")
            # New code/config fingerprints require a new workflow, based on the last publication.
            # Repair one pending day, so manual repair never requires a browser to wait for Calc.
            self.start(revision, day, actor, "chrome", activate=False)
            record = self.active()
            assert record is not None
            batch_token = self.batches.resume(record)
            job: JobRecord | None = None
            try:
                job, token = self.batches.collector.recover_archive(
                    source,
                    self.batches._checkpoint(record),
                    actor,
                    record["batch_id"],
                    values,
                    basis,
                    sources,
                )
                item = self.batches._day(record, day)
                item["job_id"], item["state"] = job.job_id, "collecting"
                item["attempts"].append(job.job_id)
                record["state"] = "collecting"
                self.batches._save(record)
                if sources:
                    record["recovery_pending"] = job.job_id
                    self.batches._save(record)
                else:
                    authorization = "Bearer " + token
                    self.batches.collector.normalize(job.job_id, authorization)
                    self.batches.collector.finish(job.job_id, authorization)
            except (ValueError, KeyError, OSError, HTTPException) as exc:
                detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
                reason = (
                    detail.get("message", str(detail)) if isinstance(detail, dict) else str(detail)
                )
                if job is not None:
                    self.batches.manager.update_collection(
                        job.job_id,
                        state="failed",
                        error=reason,
                        collection={**job.collection, "token_hash": ""},
                    )
                self.batches.pause(record, reason)
                raise
            self._save(copy.deepcopy(self.index), "recover_" + mode, actor)
            result = self.status()
            if sources:
                result["batch_collector_token"] = batch_token
            return result

    def _month_template(self, state: dict[str, Any], month: str) -> Path:
        current = state["months"].get(month)
        if current and current["status"] == "current":
            source = Path(current["path"])
            if file_hash(source) != current["sha256"]:
                raise ValueError("月度工作簿哈希变化")
            return source
        if current and current.get("opening_template"):
            source = Path(current["opening_template"])
            if file_hash(source) != current.get("opening_template_sha256"):
                raise ValueError("新月业务日报原件哈希变化")
            first = date.fromisoformat(month + "-01")
            previous = state["days"].get((first - timedelta(days=1)).isoformat())
            if not previous:
                raise ValueError("请先补完上月，再重建新月")
            seed_previous_month_day(source, first, previous["snapshot"]["粉丝&会员"][4])
            current.update(path=str(source), sha256=file_hash(source), status="current")
            return source
        raise ValueError(f"请先上传 {month} 已填写品牌方数据的当月日报，再开始新月制作")

    def template_for(self, record: dict[str, Any]) -> Path:
        item = next(x for x in record["days"] if x["state"] != "succeeded")
        month = item["date"][:7]
        state = copy.deepcopy(self.index)
        path = self._month_template(state, month)
        if state["months"] != self.index["months"]:
            self._save(state, "generate_month", record["owner_id"])
        return self.maintenance.prepare(path, date.fromisoformat(item["date"]))

    def resume(self, revision: int, actor: str) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            record = self.active()
            if not record:
                raise ValueError("没有可继续流程")
            if self.batches.file_only:
                self.batches.check_mode(record["mode"])
            if self._busy() or record["state"] == "succeeded":
                raise HTTPException(409, "流程正在执行或已完成，请刷新查看")
            if record["calculation_fingerprint"] != calculation_fingerprint():
                return self.start(
                    revision, date.fromisoformat(record["end_date"]), actor, record["mode"]
                )
            if self._can_auto_recover(record):
                return self._auto_recover(record, actor)
            record["owner_id"] = actor
            state = copy.deepcopy(self.index)
            self._save(state, "resume", actor)
            token = self.batches.resume(record)
            result = self.status()
            if token:
                result["batch_collector_token"] = token
            return result

    def _can_auto_recover(self, record: dict[str, Any] | None) -> bool:
        if not record or record["state"] != "paused" or record["mode"] != "chrome":
            return False
        item = next((i for i in record["days"] if i["state"] != "succeeded"), None)
        job = self.batches.manager.get(item["job_id"]) if item and item.get("job_id") else None
        return bool(
            item
            and item.get("page_recoveries", 0) < 2
            and job
            and job.state in {"failed", "cancelled"}
            and job.collection.get("artifacts", {}).get("evidence")
            and job.collection.get("validation", {}).get("errors")
        )

    def _auto_recover(self, record: dict[str, Any], actor: str) -> dict[str, Any]:
        item = next(i for i in record["days"] if i["state"] != "succeeded")
        source = self.batches.manager.get(item["job_id"])
        assert source is not None
        item["page_recoveries"] = item.get("page_recoveries", 0) + 1
        self.batches._save(record)
        info = self.batches.collector.diagnose(source)
        errors = info["validation"]["errors"]
        if any(
            e.get("source") not in {"P1", "P2", "P3"} or e.get("kind") not in {"missing", "invalid"}
            for e in errors
        ):
            raise ValueError("来源口径或身份需由维护人员核验，系统不会用补录绕过")
        sources = sorted({e["source"] for e in errors})
        record["owner_id"] = actor
        token = self.batches.resume(record)
        try:
            job, grant = self.batches.collector.recover_archive(
                source,
                self.batches._checkpoint(record),
                actor,
                record["batch_id"],
                {},
                "系统复用已核验来源，仅重采异常页面",
                sources,
            )
            item["job_id"], item["state"] = job.job_id, "collecting"
            item["attempts"].append(job.job_id)
            record["state"] = "collecting"
            if sources:
                record["recovery_pending"] = job.job_id
            else:
                self.batches.collector.normalize(job.job_id, "Bearer " + grant)
                self.batches.collector.finish(job.job_id, "Bearer " + grant)
            self.batches._save(record)
            self._save(copy.deepcopy(self.index), "automatic_recovery", actor)
            result = self.status()
            if token:
                result["batch_collector_token"] = token
            return result
        except Exception:
            self.batches.pause(record, "来源自动恢复未完成，进度已保存，需要维护人员核验")
            raise

    def pause(self, revision: int, actor: str) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            record = self.active()
            if not record:
                raise ValueError("没有可暂停流程")
            self.batches.pause(record)
            self._save(copy.deepcopy(self.index), "pause", actor)
            return self.status()

    def publish_day(self, record: dict[str, Any], job: JobRecord) -> None:
        if self.index["active_batch"] != record["batch_id"]:
            raise ValueError("过期回调，禁止覆盖新版本")
        day = job.report_date.isoformat()
        item = self.batches._day(record, job.report_date)
        self.batches._verify_inputs(item)
        report = Path(job.files["report"])
        state = copy.deepcopy(self.index)
        for d, saved in state["days"].items():
            if d == day:
                raise ValueError("该日期已发布，拒绝重复回调")
            if saved.get("inputs"):
                for path, digest in saved["inputs"]["hashes"].items():
                    if file_hash(Path(path)) != digest:
                        raise ValueError("归档来源哈希变化")
        previous = {d: r["snapshot"] for d, r in state["days"].items() if d[:7] == day[:7]}
        repairs = verify_range_result(
            report, {**previous, day: item["snapshot"]}, allow_registered_blank_repairs=True
        )
        state["days"][day] = {
            "snapshot": item["snapshot"],
            "semantic": semantic_snapshot(report, job.report_date),
            "authorized_history_repairs": repairs,
            "provenance": "collected_sources",
            "independently_recalculable": True,
            "inputs": copy.deepcopy(item["inputs"]),
            "version": job.job_id,
            "job_id": job.job_id,
            "source": str(report),
            "source_sha256": file_hash(report),
            "status": "current",
            "issues": copy.deepcopy(job.issues),
            "run_manifest": job.files.get("manifest"),
            "pending_metrics": (
                json.loads(Path(item["inputs"]["page"]).read_text("utf-8")).get(
                    "pending_metrics", []
                )
                if Path(item["inputs"]["page"]).suffix == ".json"
                else []
            ),
        }
        state.get("issue_backlog", {}).pop(day, None)
        month = day[:7]
        # Filling an internal gap must agree with the next checked day's fans basis.
        tomorrow = (job.report_date + timedelta(days=1)).isoformat()
        if tomorrow in state["days"]:
            expected = state["days"][tomorrow]["snapshot"]["粉丝&会员"]
            current = item["snapshot"]["粉丝&会员"]
            if isinstance(expected[6], (int, float)) and expected[4] - current[4] != expected[6]:
                raise ValueError("补缺后次日粉丝依据冲突，请核对上传基准")
        state["months"][month]["status"] = "current"
        self._publication(state, month, report, record["owner_id"], "publish_day")

    def finalize(self, record: dict[str, Any]) -> None:
        if self.index["active_batch"] != record["batch_id"]:
            raise ValueError("过期流程")
        for item in record["days"]:
            if item["date"] not in self.index["days"]:
                raise ValueError("存在尚未发布日期")
        state = copy.deepcopy(self.index)
        if (state.get("catalog_pending_impact") or {}).get("dates") and all(
            d in state["days"] and state["days"][d].get("status") == "current"
            for d in state["catalog_pending_impact"]["dates"]
        ):
            # Clear only for a rebuild which actually published every affected day.
            published = {item["date"] for item in record["days"] if item["state"] == "succeeded"}
            if set(state["catalog_pending_impact"]["dates"]) <= published:
                state["catalog_pending_impact"] = None
        self._save(state, "completed", record["owner_id"])

    def manual_month(self, source: Path, month: str, revision: int, actor: str) -> dict[str, Any]:
        with self.lock:
            self._check(revision)
            if self._busy():
                raise HTTPException(409, "运行中禁止更换模板")
            first = date.fromisoformat(month + "-01")
            previous = self.index["days"].get((first - timedelta(days=1)).isoformat())
            if not previous or any(d.startswith(month) for d in self.index["days"]):
                raise ValueError("只允许为已补完旧月的空白新月上传模板")
            import calendar

            validate_range_template(
                source,
                dates_between(
                    first, first.replace(day=calendar.monthrange(first.year, first.month)[1])
                ),
            )
            seed_previous_month_day(source, first, previous["snapshot"]["粉丝&会员"][4])
            target = self.root / "templates" / (secrets.token_hex(16) + ".xlsx")
            target.parent.mkdir(exist_ok=True)
            original = self.root / "templates" / (secrets.token_hex(16) + "-original.xlsx")
            shutil.copyfile(source, original)
            shutil.copyfile(source, target)
            self.month_validator(source, target, month)
            state = copy.deepcopy(self.index)
            state["months"][month] = {
                "path": str(target),
                "sha256": file_hash(target),
                "opening_template": str(original),
                "opening_template_sha256": file_hash(original),
                "status": "current",
                "stock_snapshot_date": None,
            }
            self._save(state, "manual_month_template", actor)
            return self.status()

    def download(self, version: str, kind: str) -> Path:
        with self.lock:
            self._id_path("versions", version)
            publication = next(
                (p for p in self.index["publications"] if p["version"] == version), None
            )
            if not publication or kind not in {"report", "cumulative", "presentation", "manifest"}:
                raise HTTPException(404, "版本文件不存在")
            if kind != "manifest" and not publication.get(kind):
                raise HTTPException(404, "版本文件不存在")
            path = (
                self.root / "versions" / version / "manifest.json"
                if kind == "manifest"
                else Path(publication[kind])
            )
            if not path.resolve().is_relative_to((self.root / "versions" / version).resolve()):
                raise HTTPException(404, "版本文件不存在")
            if kind != "manifest" and file_hash(path) != publication[kind + "_sha256"]:
                raise ValueError("版本文件哈希变化")
            return path
