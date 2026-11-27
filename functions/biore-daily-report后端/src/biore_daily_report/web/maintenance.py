"""A single import/preview/confirm boundary for business maintenance."""

from __future__ import annotations

import copy
import secrets
import shutil
from datetime import UTC, date, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException

from ..adapters.excel.catalog import (
    active_entry,
    apply_catalog,
    export_catalog,
    extract_catalog,
    identity,
    read_catalog,
)
from ..adapters.readers.child_order_reader import read_child_orders
from ..adapters.readers.sku_mapping_reader import read_excluded_product_ids, read_sku_mappings
from ..application.business_experience import grouped_issues, product_hints
from ..application.input_discovery import discover_inputs
from ..application.pipeline import CONFIG_ROOT
from ..application.range_report import file_hash, validate_range_template, verify_range_result
from ..core.models import SkuMapping, SourceRef
from ..core.sku_engine import calculate_skus

if TYPE_CHECKING:
    from .shared_reports import SharedReportService


class MaintenanceService:
    def __init__(self, shared: SharedReportService) -> None:
        self.shared = shared
        self.store = shared.batches.manager.store
        self._cache: tuple[str, list[dict[str, Any]]] | None = None

    def entries(self) -> list[dict[str, Any]]:
        if self.shared.index.get("catalog"):
            return copy.deepcopy(list(self.shared.index["catalog"]["entries"]))
        if not self.shared.index["months"]:
            raise ValueError("请先上传已核对日报，系统将自动读取现有商品资料")
        latest = self.shared.index["months"][max(self.shared.index["months"])]
        if self._cache and self._cache[0] == latest["sha256"]:
            return copy.deepcopy(self._cache[1])
        source = Path(latest["path"])
        if file_hash(source) != latest["sha256"]:
            raise ValueError("商品资料来源哈希变化，需要维护人员核验")
        entries = extract_catalog(source)
        self._cache = latest["sha256"], entries
        return copy.deepcopy(entries)

    def download(self, issue_id: str = "", barcode: str = "") -> Path:
        with self.shared.lock:
            target = self.shared.root / "catalog-downloads" / (secrets.token_hex(16) + ".xlsx")
            target.parent.mkdir(parents=True, exist_ok=True)
            entries = self.entries()
            if issue_id:
                issue = next(
                    (
                        g
                        for g in grouped_issues(self.shared.pending_issues())
                        if g["id"] == issue_id
                    ),
                    None,
                )
                product = next((e for e in entries if e["barcode"] == barcode), None)
                if not issue or not product or not issue["key"]:
                    raise ValueError("候选或待确认问题已变化，请刷新后重新选择")
                entries.append(
                    {
                        **product,
                        "id": "",
                        "primary": issue["key"],
                        "fallback": issue["key"],
                        "multiplier": "",
                        "divisor": "",
                        "effective_from": min(issue["dates"]),
                        "confirmation": "待确认",
                        "basis": "关联已有原始订单；请确认组成和金额拆分",
                    }
                )
            export_catalog(target, entries)
            return target

    def business_issues(self) -> list[dict[str, Any]]:
        groups = grouped_issues(self.shared.pending_issues())
        if any(g["owner"] == "business" for g in groups):
            entries = self.entries()
            for group in groups:
                if group["owner"] == "business":
                    group["candidates"] = product_hints(entries, group["title"])
        return groups

    def weekly_candidate(self) -> Path:
        from ..adapters.excel.excel_recalculator import recalculate_workbook
        from ..adapters.excel.formula_cache import validate_formula_caches
        from ..adapters.excel.template_guard import audit_calculated_formula_errors
        from ..adapters.excel.weekly_report import add_weekly_views

        with self.shared.lock:
            if self.shared._busy():
                raise ValueError("请等待当前更新完成后生成周累计试用版")
            if not self.shared.index["publications"]:
                raise ValueError("请先导入或完成日报")
            publication = copy.deepcopy(self.shared.index["publications"][-1])
            days = copy.deepcopy(self.shared.index["days"])
        source = Path(publication["report"])
        if file_hash(source) != publication["report_sha256"]:
            raise ValueError("日报归档哈希变化，需要维护人员核验")
        target = self.shared.root / "candidates" / (secrets.token_hex(16) + ".xlsx")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        if file_hash(target) != publication["report_sha256"]:
            raise ValueError("日报归档副本校验失败，需要维护人员核验")
        add_weekly_views(target, days)
        recalculate_workbook(target)
        validate_formula_caches(target)
        errors = audit_calculated_formula_errors(target, baseline_path=source)
        if errors:
            raise ValueError("周累计试用版仍有公式问题，已保留正式日报，需要维护人员核验")
        verify_range_result(
            target,
            {d: r["snapshot"] for d, r in days.items() if d.startswith(publication["month"])},
            allow_registered_blank_repairs=True,
        )
        return target

    def preview(self, path: Path, purpose: str, actor: str, month: str = "") -> dict[str, Any]:
        with self.shared.lock:
            if self.shared._busy():
                raise HTTPException(409, "正在更新日报，完成或暂停后即可维护资料")
            token = secrets.token_hex(16)
            root = self.shared.root / "previews" / token
            root.mkdir(parents=True)
            source = root / "original.xlsx"
            shutil.copyfile(path, source)
            value: dict[str, Any] = {
                "preview_id": token,
                "purpose": purpose,
                "actor": actor,
                "revision": self.shared.index["revision"],
                "source": str(source),
                "sha256": file_hash(source),
                "created_at": datetime.now(UTC).isoformat(),
            }
            if purpose == "catalog":
                entries, changed = read_catalog(source, self.entries())
                if not changed:
                    raise ValueError("没有商品变化，无需重复确认")
                import yaml

                adjustments = yaml.safe_load(
                    (CONFIG_ROOT / "sku_mapping_adjustments.yaml").read_text("utf-8")
                )
                groups = yaml.safe_load((CONFIG_ROOT / "business_rules.yaml").read_text("utf-8"))[
                    "category_groups"
                ]
                supported = {category for categories in groups.values() for category in categories}
                supported.update({"男士", "鼻贴", "赠品", "洗手液"})
                for entry in entries:
                    if entry["id"] not in changed:
                        continue
                    if entry["category"] not in supported:
                        raise ValueError(
                            f"新分类“{entry['category']}”需要维护人员完成品类适配；已有日报保持不变"
                        )
                    for override in adjustments.get("overrides", []):
                        match = override.get("match", {})
                        if match.get("barcode") == entry["barcode"] and match.get("code") in {
                            entry["primary"],
                            entry["fallback"],
                        }:
                            raise ValueError(
                                "这条规则已有独立业务约定，请由维护人员核对约定后统一调整"
                            )
                value.update(entries=entries, changed=changed)
                value["impact"] = self.impact(entries, changed)
            elif purpose == "month_template":
                first = date.fromisoformat(month + "-01")
                import calendar

                days = [
                    first.replace(day=i)
                    for i in range(1, calendar.monthrange(first.year, first.month)[1] + 1)
                ]
                validate_range_template(source, days)
                value["month"] = month
                existing = {
                    d: r["snapshot"]
                    for d, r in self.shared.index["days"].items()
                    if d.startswith(month)
                }
                if existing:
                    verify_range_result(source, existing)
                value["impact"] = {"dates": [], "unavailable": [], "changes": []}
            else:
                raise ValueError("无法识别维护文件用途")
            self.store.save("previews", token, value)
            return self._public(value)

    @staticmethod
    def _public(value: dict[str, Any]) -> dict[str, Any]:
        return {
            "preview_id": value["preview_id"],
            "purpose": value["purpose"],
            "revision": value["revision"],
            "month": value.get("month"),
            "changed_count": len(value.get("changed", [])),
            "impact": value["impact"],
            "changes": [
                {
                    k: entry.get(k, "")
                    for k in (
                        "name",
                        "barcode",
                        "primary",
                        "fallback",
                        "category",
                        "multiplier",
                        "divisor",
                        "effective_from",
                        "basis",
                    )
                }
                for entry in value.get("entries", [])
                if entry["id"] in value.get("changed", [])
            ],
        }

    @staticmethod
    def _after(
        before: list[SkuMapping], entries: list[dict[str, Any]], changed: list[str], day: date
    ) -> list[SkuMapping]:
        result = list(before)
        for entry in entries:
            if entry["id"] not in changed:
                continue
            current = active_entry(entry, day)
            if not current or current.get("confirmation") != "已确认":
                continue
            keys = set()
            version: dict[str, Any] | None = entry
            while version:
                keys.add(identity(version))
                version = version.get("previous")
            result = [
                m
                for m in result
                if (m.primary_code, m.fallback_code or m.primary_code, m.barcode) not in keys
            ]
            result.append(
                SkuMapping(
                    primary_code=current["primary"],
                    fallback_code=current["fallback"] or None,
                    category=current["category"],
                    barcode=current["barcode"],
                    quantity_multiplier=current["multiplier"],
                    amount_divisor=current["divisor"],
                    source=SourceRef(
                        file="商品维护表", sheet="商品维护", row=1, business_key=current["id"]
                    ),
                )
            )
        return result

    def impact(self, entries: list[dict[str, Any]], changed: list[str]) -> dict[str, Any]:
        dates, unavailable, changes = [], [], []
        earliest = min(e["effective_from"] for e in entries if e["id"] in changed)
        cached = {}
        for day, record in sorted(self.shared.index["days"].items()):
            if day < earliest:
                continue
            source = Path(record["source"])
            if not record.get("inputs"):
                unavailable.append(day)
                continue
            if file_hash(source) != record["source_sha256"]:
                raise ValueError("历史日报归档哈希变化，需要维护人员核验")
            for filename, digest in record["inputs"]["hashes"].items():
                if file_hash(Path(filename)) != digest:
                    raise ValueError("历史订单归档哈希变化，需要维护人员核验")
            bundle = discover_inputs(
                Path(record["inputs"]["directory"]), source, CONFIG_ROOT / "input_contracts.yaml"
            )
            if str(source) not in cached:
                cached[str(source)] = read_sku_mappings(
                    source, CONFIG_ROOT / "sku_mapping_adjustments.yaml"
                )
            before = cached[str(source)]
            after = self._after(before, entries, changed, date.fromisoformat(day))
            orders = read_child_orders(bundle.i3_child_orders, date.fromisoformat(day))
            excluded = read_excluded_product_ids(
                source, CONFIG_ROOT / "sku_mapping_adjustments.yaml"
            )
            old, _ = calculate_skus(orders, before, excluded)
            new, _ = calculate_skus(orders, after, excluded)

            def totals(rows: Any) -> dict[Any, Any]:
                from decimal import Decimal

                result: dict[Any, Any] = {}
                for row in rows:
                    key = row.barcode, row.category
                    q, a = result.get(key, (Decimal(0), Decimal(0)))
                    result[key] = q + row.quantity, a + row.amount
                return result

            left, right = totals(old), totals(new)
            for key in left.keys() | right.keys():
                old_q, old_a = left.get(key, (0, 0))
                new_q, new_a = right.get(key, (0, 0))
                if (old_q, old_a) != (new_q, new_a):
                    dates.append(day)
                    changes.append(
                        {
                            "date": day,
                            "barcode": key[0],
                            "category": key[1],
                            "quantity_before": str(old_q),
                            "quantity_after": str(new_q),
                            "amount_before": str(old_a),
                            "amount_after": str(new_a),
                        }
                    )
        return {"dates": sorted(set(dates)), "unavailable": unavailable, "changes": changes}

    def confirm(
        self, token: str, revision: int, actor: str, recalculate: bool = False
    ) -> dict[str, Any]:
        with self.shared.lock:
            self.shared._check(revision)
            value = self.store.load("previews", token)
            if not value or value["actor"] != actor or value["revision"] != revision:
                raise HTTPException(409, "资料已变化，请重新预览")
            if self.shared._busy():
                raise HTTPException(409, "更新中不能更换资料")
            source = Path(value["source"])
            if file_hash(source) != value["sha256"]:
                raise ValueError("预览文件变化，请重新上传")
            if value["purpose"] == "month_template":
                month = value["month"]
                if not any(d.startswith(month) for d in self.shared.index["days"]):
                    return self.shared.manual_month(source, month, revision, actor)
                state = copy.deepcopy(self.shared.index)
                target = source.parent / "validated.xlsx"
                shutil.copyfile(source, target)
                self.shared.month_validator(source, target, month)
                state["months"][month].update(path=str(target), sha256=file_hash(target))
                self.shared._publication(state, month, target, actor, "template_update")
                return self.shared.status()
            if recalculate and value["impact"]["unavailable"]:
                raise ValueError("部分历史缺少原始订单，不能自动重算；已有日报仍保留")
            state = copy.deepcopy(self.shared.index)
            catalog = {
                "version": token,
                "entries": value["entries"],
                "sha256": value["sha256"],
                "source": str(source),
                "actor": actor,
                "at": datetime.now(UTC).isoformat(),
            }
            # Validate each affected monthly layout in isolated copies before activation.
            earliest = min(
                e["effective_from"] for e in value["entries"] if e["id"] in value["changed"]
            )
            for month, template in state["months"].items():
                day = max(date.fromisoformat(earliest), date.fromisoformat(month + "-01"))
                if day.strftime("%Y-%m") != month:
                    continue
                prepared = source.parent / (month + "-validated.xlsx")
                shutil.copyfile(template["path"], prepared)
                apply_catalog(prepared, value["entries"], day)
                self.shared.month_validator(Path(template["path"]), prepared, month)
            state["catalog"] = catalog
            state.setdefault("catalog_history", []).append(copy.deepcopy(catalog))
            state["catalog_pending_impact"] = value["impact"]
            for affected_day in [*value["impact"]["dates"], *value["impact"]["unavailable"]]:
                state["days"][affected_day]["catalog_pending"] = True
            self.store.save("catalog_versions", token, catalog)
            month = max(state["months"])
            self.shared._publication(
                state, month, Path(state["months"][month]["path"]), actor, "catalog_confirm"
            )
            if recalculate and value["impact"]["dates"]:
                return self.recalculate(value["impact"]["dates"][0], actor)
            return self.shared.status()

    def recalculate(self, first: str, actor: str) -> dict[str, Any]:
        state = copy.deepcopy(self.shared.index)
        affected = {d: r for d, r in state["days"].items() if d >= first}
        if any(not r.get("inputs") for r in affected.values()):
            raise ValueError("后续日期缺少归档输入，无法安全重算；原日报不变")
        for month, record in state["months"].items():
            if month >= first[:7]:
                record["status"] = "needs_rebuild"
        self.shared._save(state, "catalog_recalculate", actor)
        return self.shared.start(
            self.shared.index["revision"],
            date.fromisoformat(max(affected)),
            actor,
            "files",
            True,
            repair_from=date.fromisoformat(first),
        )

    def prepare(self, source: Path, day: date) -> Path:
        catalog = self.shared.index.get("catalog")
        if not catalog:
            return source
        key = f"{file_hash(source)}-{catalog['version']}-{day.isoformat()}"
        target = self.shared.root / "prepared" / (key + ".xlsx")
        saved = self.store.load("prepared", key)
        if saved and (not target.is_file() or file_hash(target) != saved["sha256"]):
            raise ValueError("已核验模板副本发生变化，需要维护人员核验")
        if not target.is_file():
            target.parent.mkdir(parents=True, exist_ok=True)
            temporary = target.with_suffix(".working.xlsx")
            shutil.copyfile(source, temporary)
            try:
                apply_catalog(temporary, catalog["entries"], day)
                self.shared.month_validator(source, temporary, day.strftime("%Y-%m"))
                temporary.replace(target)
                self.store.save("prepared", key, {"sha256": file_hash(target)})
            finally:
                temporary.unlink(missing_ok=True)
        return target
