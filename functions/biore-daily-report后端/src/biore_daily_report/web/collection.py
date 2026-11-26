"""Task-scoped collection, provenance checks and one-time pipeline hand-off."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import shutil
import threading
import time
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, parse_qsl, urlencode, urlsplit, urlunsplit

import yaml
from fastapi import HTTPException

from ..adapters.readers.child_order_reader import read_child_orders
from ..adapters.readers.collection_contract import validate_collection_file
from ..adapters.readers.core_daily_reader import read_core_daily
from ..adapters.readers.item_rank_reader import read_item_rank
from ..adapters.readers.page_json_reader import (
    SHOP,
    PageMetricError,
    deferred_policy,
    inspect_response_metrics,
    metric_number,
    read_page_json,
)
from ..adapters.readers.parent_order_reader import read_parent_orders
from ..adapters.readers.shopping_json_reader import normalize_shopping_json
from ..application.pipeline import CONFIG_ROOT
from ..application.range_report import write_json_atomic
from .jobs import JobManager, JobRecord

ARTIFACTS = {
    "I1": ".xlsx",
    "I2": ".xls",
    "I3": ".xlsx",
    "I4": ".xlsx",
    "pages": ".json",
    "evidence": ".json",
}
REQUIRED_ARTIFACTS = set(ARTIFACTS)
ARTIFACTS["shopping"] = ".json"
ARTIFACTS["corrections"] = ".json"
SOURCE_CODES = {"I1", "I2", "I3", "I4", "P1", "P2", "P3"}
I1_MEMBER_FIELDS = {"member_total", "new_members", "active_members", "member_gmv", "member_buyers"}


class CollectionService:
    def __init__(self, manager: JobManager, config: dict[str, Any]) -> None:
        self.manager, self.config = manager, config
        self.lock = threading.RLock()
        self.batch_lease: str | None = None
        self.refresh_batch_lease: Callable[[], None] | None = None
        self.shared_admission: Callable[[str | None], None] | None = None
        self._source_cache: dict[str, list[str]] = {}
        self.source_pages = yaml.safe_load((CONFIG_ROOT / "source_pages.yaml").read_text("utf-8"))

    def validation_context(self, record: JobRecord) -> dict[str, Any]:
        """Business-facing page links from configured routes, never captured auth URLs."""
        validation = dict(record.collection.get("validation", {}))
        errors = []
        for problem in validation.get("errors", []):
            item = dict(problem)
            code = item["source"]
            spec = self.config["sources"].get(code, {})
            page = self.source_pages.get(code, {})
            response: dict[str, Any] = next(
                (r for r in spec.get("responses", []) if r["id"] == item.get("response")), {}
            )
            previous = any(
                "{previous_date}" in str(value) for value in response.get("query", {}).values()
            )
            day = record.report_date - timedelta(days=1) if previous else record.report_date
            raw = str(spec.get("url", "")).replace("{date}", day.isoformat())
            previous_date = (record.report_date - timedelta(days=1)).isoformat()
            raw = raw.replace("{previous_date}", previous_date)
            url = urlsplit(raw)
            target = ""
            if (
                spec.get("verified")
                and url.scheme == "https"
                and url.hostname in {"sycm.taobao.com", "myseller.taobao.com", "trade.taobao.com"}
                and not url.username
                and not url.password
            ):
                query = [
                    (key, value)
                    for key, value in parse_qsl(url.query)
                    if key in {"dateRange", "dateType", "device", "activeKey"}
                ]
                target = urlunsplit((url.scheme, url.netloc, url.path, urlencode(query), ""))
            item.update(
                page_name=page.get("name", code),
                page_menu=page.get("menu", ""),
                page_date=day.isoformat(),
                page_url=target,
                can_defer=item.get("kind") in {"missing", "invalid"}
                and item["field"] in deferred_policy()["fields"],
            )
            errors.append(item)
        if errors:
            validation["errors"] = errors
            names = "、".join(f"{e['page_name']}：{e['label']}" for e in errors)
            action = (
                "本期留空并提醒补录，可打开后台核对。"
                if validation.get("state") == "warning"
                else ("已保留来源，可打开后台核对、补录或重采异常页面。")
            )
            validation["message"] = (
                f"{record.report_date.isoformat()} 页面数据待核实：{names}。{action}"
            )
        return validation

    def progress(self, record: JobRecord) -> dict[str, Any]:
        artifacts = record.collection.get("artifacts", {})
        codes = set(artifacts) & SOURCE_CODES
        evidence = artifacts.get("evidence")
        if evidence:
            digest = evidence["sha256"]
            if digest not in self._source_cache:
                path = Path(evidence["path"])
                if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                    raise ValueError("来源证据哈希变化")
                raw = json.loads(path.read_text(encoding="utf-8"))
                self._source_cache[digest] = sorted(
                    {s["code"] for s in raw.get("sources", [])} & SOURCE_CODES
                )
            codes.update(self._source_cache[digest])
        return {
            "source_codes": sorted(codes),
            "source_count": len(codes),
            "validation": self.validation_context(record),
        }

    def verify_archive(self, record: JobRecord) -> None:
        root = (self.manager.job_dir(record.job_id) / "uploads").resolve()
        required = {"I1", "I2", "I3", "I4", "evidence"}
        if required - record.collection.get("artifacts", {}).keys():
            raise ValueError("归档来源尚不齐全，请继续采集")
        if record.collection.get("shop_id") != self.config.get("shop_id"):
            raise ValueError("归档店铺不符")
        for artifact in record.collection["artifacts"].values():
            path = Path(artifact["path"]).resolve()
            if not path.is_relative_to(root):
                raise ValueError("归档路径越界")
            if hashlib.sha256(path.read_bytes()).hexdigest() != artifact["sha256"]:
                raise ValueError("归档文件哈希变化")
        retained = record.collection.get("recollection_base")
        if retained:
            path = Path(retained["path"]).resolve()
            if (
                not path.is_relative_to(root)
                or hashlib.sha256(path.read_bytes()).hexdigest() != retained["sha256"]
            ):
                raise ValueError("复用来源证据路径或哈希变化")
        self._validate_evidence(root / "evidence.json", record)

    def _metric_values(
        self,
        record: JobRecord,
        evidence: dict[str, Any],
        *,
        allow_deferred: bool = False,
    ) -> dict[str, dict[str, str | None]]:
        values: dict[str, dict[str, str | None]] = {}
        errors = []
        for source in evidence["sources"]:
            if source["code"].startswith("P"):
                found, problems = inspect_response_metrics(source, self._page_spec(source["code"]))
                values[source["code"]] = {k: v for k, v in found.items()}
                errors.extend(problems)
        artifact = record.collection.get("artifacts", {}).get("corrections")
        if artifact:
            raw = json.loads(Path(artifact["path"]).read_text(encoding="utf-8"))
            if (
                raw["report_date"] != record.report_date.isoformat()
                or raw["shop_id"] != self.config["shop_id"]
                or raw["evidence_sha256"] != record.collection["artifacts"]["evidence"]["sha256"]
                or not raw.get("actor")
                or not raw.get("basis")
                or not raw.get("at")
            ):
                raise ValueError("补录日期、店铺、证据或审计信息不符")
            eligible = {
                e["field"]: e
                for e in errors
                if e["kind"] == "missing"
                or (e["kind"] == "invalid" and e["field"] in deferred_policy()["fields"])
            }
            for field, value in raw["values"].items():
                if field not in eligible:
                    raise ValueError("只允许补录当前缺失或可隔离的异常指标，不得覆盖已有有效数值")
                problem = eligible[field]
                values[problem["source"]][field] = metric_number(field, value)
            errors = [e for e in errors if e["field"] not in raw["values"]]
        if errors and allow_deferred:
            eligible_fields = deferred_policy()["fields"]
            pending = [
                e
                for e in errors
                if e["kind"] in {"missing", "invalid"} and e["field"] in eligible_fields
            ]
            for item in pending:
                values[item["source"]][item["field"]] = None
            errors = [e for e in errors if e not in pending]
            self.manager.update_collection(
                record.job_id, collection={**record.collection, "pending_metrics": pending}
            )
        if errors:
            raise PageMetricError(errors, record.report_date.isoformat())
        return values

    def _page_spec(self, code: str) -> dict[str, Any]:
        spec = self.config["sources"][code]
        # J:N is supplied and validated from I1; never ask users to override it via P3.
        if code == "P3":
            return {
                **spec,
                "metrics": {
                    k: v for k, v in spec.get("metrics", {}).items() if k not in I1_MEMBER_FIELDS
                },
            }
        return dict(spec)

    def diagnose(self, record: JobRecord) -> dict[str, Any]:
        self.verify_archive(record)
        root = self.manager.job_dir(record.job_id) / "uploads"
        try:
            self._metric_values(record, json.loads((root / "evidence.json").read_text("utf-8")))
            validation: dict[str, Any] = {"stage": "normalizing", "state": "ready", "errors": []}
        except PageMetricError as exc:
            validation = {
                "stage": "normalizing",
                "state": "blocked",
                "errors": exc.errors,
                "message": str(exc),
                "report_date": record.report_date.isoformat(),
            }
        self.manager.update_collection(
            record.job_id, collection={**record.collection, "validation": validation}
        )
        return {**self.progress(record), "report_date": record.report_date.isoformat()}

    def recover_archive(
        self,
        source: JobRecord,
        template: Path,
        actor: str,
        batch_id: str,
        values: dict[str, str],
        basis: str,
        sources: list[str],
    ) -> tuple[JobRecord, str]:
        """New attempt only; old evidence, grants and publications stay immutable."""
        self.verify_archive(source)
        evidence = source.collection["artifacts"]["evidence"]
        raw = json.loads(Path(evidence["path"]).read_text("utf-8"))
        missing = {}
        for item in raw["sources"]:
            if item["code"].startswith("P"):
                _, problems = inspect_response_metrics(item, self._page_spec(item["code"]))
                missing.update(
                    {
                        e["field"]: e
                        for e in problems
                        if e["kind"] == "missing"
                        or (e["kind"] == "invalid" and e["field"] in deferred_policy()["fields"])
                    }
                )
        if values and (not basis.strip() or set(values) - missing.keys()):
            raise ValueError("补录必须填写依据，且只允许填写原始接口缺失指标")
        for field, value in values.items():
            metric_number(field, value)
        if set(sources) - {"P1", "P2", "P3"}:
            raise ValueError("只允许重采页面来源")
        record, token = self.create(source.report_date, actor, template, batch_id=batch_id)
        authorization = "Bearer " + token
        root = self.manager.job_dir(record.job_id) / "uploads"
        metadata = {
            **record.collection,
            "reused_from": source.job_id,
            "evidence_not_before": source.collection.get(
                "evidence_not_before", source.created_at.isoformat()
            ),
            "recollect_sources": sources,
        }
        self.manager.update_collection(record.job_id, collection=metadata)
        try:
            for code, artifact in source.collection["artifacts"].items():
                if code in {"I1", "I2", "I3", "I4", "shopping"}:
                    self.commit(
                        record.job_id,
                        authorization,
                        code,
                        Path(artifact["path"]),
                        artifact.get("original_name", ""),
                    )
            prior = source.collection["artifacts"].get("corrections")
            corrections: dict[str, Any] = (
                json.loads(Path(prior["path"]).read_text("utf-8")) if prior else {}
            )
            combined = {**corrections.get("values", {}), **values}
            if sources:
                combined = {
                    k: v
                    for k, v in combined.items()
                    if k in missing and missing[k]["source"] not in sources
                }
                retained = root / "reused-evidence.json"
                shutil.copyfile(evidence["path"], retained)
                self.manager.update_collection(
                    record.job_id,
                    collection={
                        **record.collection,
                        "recollection_base": {"path": str(retained), "sha256": evidence["sha256"]},
                        "pending_corrections": combined,
                        "correction_history": [*corrections.get("history", []), corrections]
                        if corrections
                        else [],
                    },
                )
            else:
                self.commit(record.job_id, authorization, "evidence", Path(evidence["path"]))
                if combined:
                    self._save_corrections(
                        record,
                        authorization,
                        combined,
                        actor,
                        basis,
                        [corrections] if corrections else [],
                    )
        except Exception:
            self.manager.update_collection(
                record.job_id, state="failed", collection={**record.collection, "token_hash": ""}
            )
            raise
        return record, token

    def _save_corrections(
        self,
        record: JobRecord,
        authorization: str,
        values: dict[str, str],
        actor: str,
        basis: str,
        history: list[Any],
    ) -> None:
        root = self.manager.job_dir(record.job_id) / "uploads"
        temporary = root / (secrets.token_hex(16) + ".json")
        try:
            temporary.write_text(
                json.dumps(
                    {
                        "report_date": record.report_date.isoformat(),
                        "shop_id": self.config["shop_id"],
                        "actor": actor,
                        "at": datetime.now(UTC).isoformat(),
                        "basis": basis,
                        "evidence_sha256": record.collection["artifacts"]["evidence"]["sha256"],
                        "values": values,
                        "history": history,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            self.commit(record.job_id, authorization, "corrections", temporary)
        finally:
            temporary.unlink(missing_ok=True)

    def expire_collections(self) -> None:
        with self.lock:
            for job in self.manager.list():
                if (
                    job.state in {"awaiting_login", "collecting"}
                    and job.collection
                    and datetime.fromisoformat(job.collection["expires_at"]) <= datetime.now(UTC)
                ):
                    self.manager._update(
                        job.job_id,
                        state="failed",
                        error="采集授权已过期",
                        collection={**job.collection, "token_hash": ""},
                    )

    def create(
        self, report_date: date, owner: str, template: Path, *, batch_id: str | None = None
    ) -> tuple[JobRecord, str]:
        with self.lock:
            if self.shared_admission:
                self.shared_admission(batch_id)
            self.expire_collections()
            if self.refresh_batch_lease:
                self.refresh_batch_lease()
            if self.batch_lease and self.batch_lease != batch_id:
                raise HTTPException(409, "当前店铺有批次正在采集，请稍后再试")
            if any(
                job.state in {"awaiting_login", "collecting", "validating"} and job.collection
                for job in self.manager.list()
            ):
                raise HTTPException(409, "当前店铺有其他采集任务，请等待完成或停止")
            return self._create(report_date, owner, template, batch_id=batch_id)

    def _create(
        self, report_date: date, owner: str, template: Path, *, batch_id: str | None = None
    ) -> tuple[JobRecord, str]:
        if not template.is_file():
            raise HTTPException(503, "服务器未配置日报模板")
        job_id, token = self.manager.new_job_id(), secrets.token_urlsafe(32)
        root = self.manager.job_dir(job_id) / "uploads"
        root.mkdir(parents=True)
        with template.open("rb") as source, (root / "template.xlsx").open("xb") as target:
            shutil.copyfileobj(source, target)
        record = self.manager.reserve_collection(
            job_id,
            report_date,
            owner,
            {
                "batch_id": batch_id,
                "token_hash": hashlib.sha256(token.encode()).hexdigest(),
                "expires_at": (datetime.now(UTC) + timedelta(hours=2)).isoformat(),
                "artifacts": {},
                "shop_id": self.config.get("shop_id", ""),
                "config_sha256": hashlib.sha256(
                    json.dumps(
                        self.config,
                        ensure_ascii=False,
                        sort_keys=True,
                    ).encode()
                ).hexdigest(),
                "allow_deferred": True,
            },
        )
        return record, token

    def authorize(self, job_id: str, authorization: str) -> JobRecord:
        record = self.manager.get(job_id)
        token = authorization.removeprefix("Bearer ") if authorization.startswith("Bearer ") else ""
        expected = record.collection.get("token_hash", "") if record else ""
        if (
            not record
            or not token
            or not expected
            or not hmac.compare_digest(hashlib.sha256(token.encode()).hexdigest(), expected)
        ):
            raise HTTPException(401, "采集授权无效或已撤销")
        if datetime.fromisoformat(record.collection["expires_at"]) <= datetime.now(UTC):
            raise HTTPException(401, "采集授权已过期，请重新创建任务")
        if record.state not in {"awaiting_login", "collecting"}:
            raise HTTPException(409, "任务已停止接收数据")
        return record

    def reserve_export(self, job_id: str, authorization: str) -> dict[str, int]:
        """A server clock also protects the interval across clients and browser restarts."""
        with self.lock:
            self.authorize(job_id, authorization)
            interval = self.config.get("order_export_interval_ms", 305000)
            if not isinstance(interval, int) or interval < 300000:
                raise HTTPException(409, "订单导出间隔配置无效")
            path = self.manager.data_root / "order_export_clock.json"
            clocks = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
            shop = self.config["shop_id"]
            now = int(time.time() * 1000)
            wait_ms = max(0, int(clocks.get(shop, 0)) + interval - now)
            if not wait_ms:
                clocks[shop] = now
                write_json_atomic(path, clocks)
            return {"wait_ms": wait_ms}

    def commit(
        self,
        job_id: str,
        authorization: str,
        code: str,
        temporary: Path,
        original_name: str = "",
    ) -> None:
        with self.lock:
            record = self.authorize(job_id, authorization)
            digest = hashlib.sha256(temporary.read_bytes()).hexdigest()
            artifacts = dict(record.collection["artifacts"])
            root = self.manager.job_dir(job_id) / "uploads"
            if code == "evidence" and record.collection.get("recollect_sources"):
                incoming = json.loads(temporary.read_text("utf-8"))
                selected = record.collection["recollect_sources"]
                if len(incoming.get("sources", [])) != len(selected) or {
                    s["code"] for s in incoming["sources"]
                } != set(selected):
                    raise ValueError("重采仅允许提交指定页面来源")
                for item in incoming["sources"]:
                    collected = datetime.fromisoformat(item["collected_at"])
                    if collected.tzinfo is None or collected < record.created_at:
                        raise ValueError("重采页面证据早于本次任务")
                retained = record.collection["recollection_base"]
                old = Path(retained["path"]).read_bytes()
                if hashlib.sha256(old).hexdigest() != retained["sha256"]:
                    raise ValueError("复用来源证据哈希变化")
                merged = [s for s in json.loads(old)["sources"] if s["code"] not in selected]
                merged.extend(incoming["sources"])
                temporary.write_text(
                    json.dumps({"sources": merged}, ensure_ascii=False), encoding="utf-8"
                )
                digest = hashlib.sha256(temporary.read_bytes()).hexdigest()
            if code in artifacts:
                if artifacts[code]["sha256"] != digest:
                    raise HTTPException(409, "同一来源重复回传的内容不同，请新建任务")
                return
            target = (
                root / "inputs" / (code + ARTIFACTS[code])
                if code.startswith("I")
                else root / (code + ".json")
            )
            target.parent.mkdir(exist_ok=True)
            if code.startswith("I"):
                if (
                    not original_name
                    or original_name in {".", ".."}
                    or any(character in original_name for character in "/\\\x00\r\n")
                    or Path(original_name).suffix.lower() != ARTIFACTS[code]
                ):
                    raise HTTPException(400, "原始报表文件名不合法")
                original_dir = root / "originals" / code
                original_dir.mkdir(parents=True, exist_ok=True)
                with (
                    temporary.open("rb") as source,
                    (original_dir / original_name).open("xb") as output,
                ):
                    shutil.copyfileobj(source, output)
            with temporary.open("rb") as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)
            artifacts[code] = {
                "path": str(target),
                "sha256": digest,
                "bytes": target.stat().st_size,
                "original_name": original_name,
            }
            collection = {**record.collection, "artifacts": artifacts}
            self.manager.update_collection(job_id, state="collecting", collection=collection)
            if code == "evidence" and record.collection.get("pending_corrections"):
                self._save_corrections(
                    record,
                    authorization,
                    record.collection["pending_corrections"],
                    record.owner_id or "",
                    "复用已确认补录，详见历史依据",
                    record.collection["correction_history"],
                )

    def finish(self, job_id: str, authorization: str) -> None:
        with self.lock:
            record = self.authorize(job_id, authorization)
            artifacts = record.collection["artifacts"]
            missing = REQUIRED_ARTIFACTS - artifacts.keys()
            if missing:
                raise HTTPException(409, "采集尚不齐全：" + ", ".join(sorted(missing)))
            if not self.config.get("shop_id") or not self.config.get("verified"):
                raise HTTPException(409, "真实店铺及后台来源适配尚未验证，禁止启动制作")
            current_hash = hashlib.sha256(
                json.dumps(
                    self.config,
                    ensure_ascii=False,
                    sort_keys=True,
                ).encode()
            ).hexdigest()
            if current_hash != record.collection["config_sha256"]:
                raise HTTPException(409, "采集契约已变化，请重新创建任务")
            root = self.manager.job_dir(job_id) / "uploads"
            self.manager.update_collection(job_id, state="validating")
            try:
                self.verify_archive(record)
                for item in artifacts.values():
                    digest = hashlib.sha256(Path(item["path"]).read_bytes()).hexdigest()
                    if digest != item["sha256"]:
                        raise ValueError("采集文件哈希不一致")
                contracts = yaml.safe_load(
                    (CONFIG_ROOT / "input_contracts.yaml").read_text(
                        encoding="utf-8",
                    )
                )
                for spec in contracts.values():
                    if spec["code"] in {"I1", "I2", "I3", "I4"}:
                        code = spec["code"]
                        validate_collection_file(
                            root / "inputs" / (code + ARTIFACTS[code]),
                            spec,
                            record.report_date,
                        )
                core = read_core_daily(root / "inputs/I1.xlsx", record.report_date)
                read_item_rank(root / "inputs/I2.xls", record.report_date)
                read_child_orders(root / "inputs/I3.xlsx", record.report_date)
                read_parent_orders(root / "inputs/I4.xlsx", record.report_date)
                pages = read_page_json(root / "pages.json", record.report_date)
                raw = json.loads((root / "pages.json").read_text(encoding="utf-8"))
                if raw["shop_id"] != self.config["shop_id"]:
                    raise ValueError("页面店铺ID与绑定店铺不符")
                # I1 is authoritative for the member snapshot J:N.
                for field in (
                    "member_total",
                    "new_members",
                    "active_members",
                    "member_gmv",
                    "member_buyers",
                ):
                    if getattr(core, field) != getattr(pages, field):
                        raise ValueError(f"页面JSON的{field}与I1同日快照不一致")
                self._validate_evidence(root / "evidence.json", record)
                evidence = json.loads((root / "evidence.json").read_text(encoding="utf-8"))
                extracted: dict[str, Decimal | None] = {}
                authoritative = {
                    "member_total",
                    "new_members",
                    "active_members",
                    "member_gmv",
                    "member_buyers",
                }
                values_by_source = self._metric_values(
                    record, evidence, allow_deferred=record.collection.get("allow_deferred", False)
                )
                for source in evidence["sources"]:
                    if not source["code"].startswith("P"):
                        continue
                    values = values_by_source[source["code"]]
                    for field, value in values.items():
                        if field in extracted:
                            raise ValueError("页面指标来源重复")
                        extracted[field] = Decimal(value) if value is not None else None
                    snapshots = [
                        item for item in pages.snapshots if item.page_code == source["code"]
                    ]
                    if not snapshots or any(item.url != source["url"] for item in snapshots):
                        raise ValueError("页面快照与来源证据不一致")
                previous = extracted.pop("previous_total_fans")
                total_fans = extracted["total_fans"]
                assert previous is not None and total_fans is not None
                extracted["net_fans"] = total_fans - previous
                expected_fields = set(raw["metrics"]) - authoritative
                if expected_fields - extracted.keys():
                    raise ValueError("原始接口未覆盖页面JSON所需指标")
                for field in expected_fields:
                    actual = getattr(pages, field)
                    if extracted[field] != (Decimal(str(actual)) if actual is not None else None):
                        raise ValueError(f"{field}与目标接口原始响应不一致")
            except Exception as exc:
                self.manager.update_collection(
                    job_id,
                    state="failed",
                    error=str(exc),
                    collection={**record.collection, "token_hash": ""},
                )
                raise HTTPException(422, "采集校验未通过：" + str(exc)) from None
            manifest = {
                "job_id": job_id,
                "report_date": record.report_date.isoformat(),
                "shop_name": SHOP,
                "shop_id": self.config["shop_id"],
                "contract_version": "1",
                "status": "validated",
                "config_sha256": current_hash,
                "artifacts": artifacts,
                "reused_from": record.collection.get("reused_from"),
                "pending_metrics": record.collection.get("pending_metrics", []),
            }
            (root / "acquisition_manifest.json").write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            self.manager.start_collected(job_id)

    def normalize(self, job_id: str, authorization: str) -> None:
        """Generate pages.json from raw evidence on the server, preserving decimal values."""
        with self.lock:
            record = self.authorize(job_id, authorization)
            required = {"I1", "I2", "I3", "I4", "evidence"}
            missing = required - record.collection["artifacts"].keys()
            if missing:
                raise HTTPException(409, "采集尚不齐全：" + ", ".join(sorted(missing)))
            if not self.config.get("verified") or not self.config.get("shop_id"):
                raise HTTPException(409, "后台来源尚未验证")
            root = self.manager.job_dir(job_id) / "uploads"
            temporary = root / (secrets.token_hex(16) + ".json")
            try:
                self._validate_evidence(root / "evidence.json", record)
                core = read_core_daily(root / "inputs/I1.xlsx", record.report_date)
                evidence = json.loads((root / "evidence.json").read_text(encoding="utf-8"))
                values_by_source = self._metric_values(
                    record, evidence, allow_deferred=record.collection.get("allow_deferred", False)
                )
                metrics: dict[str, str | None] = {}
                snapshots = []
                for source in evidence["sources"]:
                    code = source["code"]
                    if not code.startswith("P"):
                        continue
                    values = values_by_source[code]
                    if metrics.keys() & values.keys():
                        raise ValueError("页面指标来源重复")
                    metrics.update(values)
                    snapshots.append(
                        {
                            "page_code": code,
                            "report_date": record.report_date.isoformat(),
                            "collected_at": source["collected_at"],
                            "url": source["url"],
                            "values": {k: v for k, v in values.items() if v is not None},
                            "screenshot": f"evidence.json#sources/{code}/screenshot",
                        }
                    )
                previous_value = metrics.pop("previous_total_fans")
                fans_value = metrics["total_fans"]
                assert previous_value is not None and fans_value is not None
                metrics["net_fans"] = str(Decimal(fans_value) - Decimal(previous_value))
                for field in (
                    "member_total",
                    "new_members",
                    "active_members",
                    "member_gmv",
                    "member_buyers",
                ):
                    value = getattr(core, field)
                    if value is None:
                        raise ValueError(f"I1同日快照缺少{field}")
                    metrics[field] = str(value)
                payload = {
                    "contract_version": "1",
                    "shop_name": self.config["shop_name"],
                    "shop_id": self.config["shop_id"],
                    "report_date": record.report_date.isoformat(),
                    "metrics": metrics,
                    "snapshots": snapshots,
                    "pending_metrics": record.collection.get("pending_metrics", []),
                }
                temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
                read_page_json(temporary, record.report_date)
                self.commit(job_id, authorization, "pages", temporary, "pages.json")
                pending = record.collection.get("pending_metrics", [])
                self.manager.update_collection(
                    job_id,
                    collection={
                        **record.collection,
                        "validation": {
                            "stage": "normalizing",
                            "state": "warning" if pending else "passed",
                            "errors": pending,
                        },
                    },
                )
            except PageMetricError as exc:
                validation = {
                    "stage": "normalizing",
                    "state": "blocked",
                    "errors": exc.errors,
                    "message": str(exc),
                    "report_date": record.report_date.isoformat(),
                }
                self.manager.update_collection(
                    job_id, collection={**record.collection, "validation": validation}
                )
                raise HTTPException(422, validation) from None
            except (ValueError, KeyError, TypeError, OSError) as exc:
                raise HTTPException(422, "原始数据标准化失败：" + str(exc)) from None
            finally:
                temporary.unlink(missing_ok=True)

    def shopping(self, job_id: str, authorization: str) -> dict[str, Any]:
        """Validate before accepting I4; rejection leaves official export available."""
        with self.lock:
            record = self.authorize(job_id, authorization)
            root = self.manager.job_dir(job_id) / "uploads"
            temporary = root / (secrets.token_hex(16) + ".xlsx")
            if "I4" in record.collection["artifacts"]:
                raise HTTPException(409, "I4已接收")
            try:
                result = normalize_shopping_json(
                    root / "shopping.json",
                    temporary,
                    record.report_date,
                    read_child_orders(root / "inputs/I3.xlsx", record.report_date),
                    CONFIG_ROOT / "shopping_json.yaml",
                )
                self.commit(job_id, authorization, "I4", temporary, "I4_validated_json.xlsx")
                return {"accepted": True, **result}
            except (ValueError, KeyError, TypeError, OSError, ArithmeticError) as exc:
                return {"accepted": False, "reason": str(exc)[:300]}
            finally:
                temporary.unlink(missing_ok=True)

    def _validate_evidence(self, path: Path, record: JobRecord) -> None:
        evidence = json.loads(path.read_text(encoding="utf-8"))
        sources = evidence.get("sources", [])
        if len(sources) != 7 or {item["code"] for item in sources} != {
            "I1",
            "I2",
            "I3",
            "I4",
            "P1",
            "P2",
            "P3",
        }:
            raise ValueError("缺少七项来源证据")
        for item in sources:
            spec = self.config["sources"][item["code"]]
            url = urlsplit(item["url"])
            expected = urlsplit(spec["url"])
            if (
                not spec["verified"]
                or item["shop_name"] != SHOP
                or item["shop_id"] != self.config["shop_id"]
                or item["report_date"] != record.report_date.isoformat()
                or url.scheme != "https"
                or url.hostname != expected.hostname
                or url.path != expected.path
                or url.username
                or url.password
            ):
                raise ValueError("店铺、日期或来源路径证据不符")
            screenshot = base64.b64decode(item.get("screenshot", ""), validate=True)
            if not screenshot.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("缺少页面截图证据")
            collected = datetime.fromisoformat(item["collected_at"])
            not_before = datetime.fromisoformat(
                record.collection.get("evidence_not_before", record.created_at.isoformat())
            )
            if collected.tzinfo is None or collected < not_before:
                raise ValueError("页面证据缺少时区或早于当前任务")
            if item["code"] == "I4" and item.get("mode") == "validated_json":
                if "shopping" not in record.collection["artifacts"]:
                    raise ValueError("缺少购物金原始JSON")
                root = self.manager.job_dir(record.job_id) / "uploads"
                temporary = root / (secrets.token_hex(16) + ".xlsx")
                try:
                    normalize_shopping_json(
                        root / "shopping.json",
                        temporary,
                        record.report_date,
                        read_child_orders(root / "inputs/I3.xlsx", record.report_date),
                        CONFIG_ROOT / "shopping_json.yaml",
                    )
                    # Compare normalized records, avoiding ZIP timestamps in file hashes.
                    before = read_parent_orders(root / "inputs/I4.xlsx", record.report_date)
                    after = read_parent_orders(temporary, record.report_date)
                    if [(x.raw_fields) for x in before] != [(x.raw_fields) for x in after]:
                        raise ValueError("I4与原始JSON重新标准化结果不符")
                finally:
                    temporary.unlink(missing_ok=True)
            elif spec.get("date_policy") == "request_and_file":
                start = spec["download"]["start"]
                day = record.report_date.isoformat()
                start_ms = str(
                    int(datetime.fromisoformat(day + "T00:00:00+08:00").timestamp() * 1000)
                )
                end_ms = str(
                    int(datetime.fromisoformat(day + "T23:59:59+08:00").timestamp() * 1000)
                )
                expected_request = {
                    "url": start["url"],
                    "method": start["method"],
                    "body": start["body"]
                    .replace("{day_start_ms}", start_ms)
                    .replace("{day_end_ms}", end_ms),
                }
                if item.get("export_request") != expected_request:
                    raise ValueError("订单导出付款日期或字段证据不符")
            if item["code"].startswith("P"):
                responses = item.get("responses", [])
                expected_ids = {entry["id"] for entry in spec.get("responses", [])}
                if (
                    not expected_ids
                    or len(responses) != len(expected_ids)
                    or {entry["id"] for entry in responses} != expected_ids
                ):
                    raise ValueError("缺少已验证目标接口响应")
                for response in responses:
                    rule = next(
                        entry for entry in spec["responses"] if entry["id"] == response["id"]
                    )
                    actual, expected = urlsplit(response["url"]), urlsplit(rule["url"])
                    query = parse_qs(actual.query)
                    previous = (record.report_date - timedelta(days=1)).isoformat()
                    if (
                        actual.scheme != "https"
                        or actual.hostname != expected.hostname
                        or actual.path != expected.path
                        or actual.username
                        or actual.password
                        or any(
                            query.get(key)
                            != [
                                str(value)
                                .replace(
                                    "{date}",
                                    record.report_date.isoformat(),
                                )
                                .replace("{previous_date}", previous)
                            ]
                            for key, value in rule.get("query", {}).items()
                        )
                    ):
                        raise ValueError("目标接口地址或筛选参数不符")
                    if not isinstance(response.get("body"), str):
                        raise ValueError("原始接口响应必须保留为文本")
                    json.loads(response["body"])


def load_collection_config() -> dict[str, Any]:
    if os.getenv("P1_MODE") == "core":
        return {"verified": False, "sources": {}}
    path = Path(os.getenv("BIORE_COLLECTION_CONFIG", str(CONFIG_ROOT / "chrome_collection.yaml")))
    config = dict(yaml.safe_load(path.read_text(encoding="utf-8")))
    labels = yaml.safe_load((CONFIG_ROOT / "page_metric_labels.yaml").read_text("utf-8"))
    for source in config.get("sources", {}).values():
        for field, mapping in source.get("metrics", {}).items():
            mapping.setdefault("label", labels.get(field, field))
    return config
