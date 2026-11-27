"""Explicitly approved business presentation; source transactions remain unchanged."""

from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml

from ..core.models import ChildOrderRecord, SkuMapping


def approved_treatments(
    path: Path,
    day: date,
    orders: list[ChildOrderRecord],
    mappings: list[SkuMapping],
    unmapped: set[str],
    *,
    conflicts: dict[str, str] | None = None,
) -> tuple[set[str], dict[str, Decimal], list[dict[str, Any]]]:
    config = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    gifts: set[str] = set()
    duplicated: dict[str, Decimal] = {}
    records: list[dict[str, Any]] = []
    for kind in ("gift_rules", "combo_rules"):
        for rule in config.get(kind, []):
            code = str(rule["code"])
            if day < date.fromisoformat(str(rule["effective_from"])):
                continue
            rows = [row for row in orders if row.merchant_code == code]
            if not rows:
                continue
            amount = sum((row.buyer_payable_amount for row in rows), Decimal("0"))
            quantity = sum((row.quantity for row in rows), Decimal("0"))
            if kind == "gift_rules":
                if code not in unmapped:
                    message = f"已确认赠品 {code} 同时出现SKU映射，请先核对规则"
                    if conflicts is None:
                        raise ValueError(message)
                    conflicts[code] = message
                    continue
                gifts.add(code)
                explanation = "业务赠品SKU日期列展示0；原始数量和买家应付保留，不计入三个品类"
                display = Decimal("0")
            else:
                matches = [m for m in mappings if code in {m.primary_code, m.fallback_code}]
                expected = list(rule["barcodes"])
                if sorted(m.barcode for m in matches) != sorted(expected) or any(
                    m.amount_divisor != 1 for m in matches
                ):
                    message = f"已确认组合 {code} 的组成SKU或展示金额规则与模板不符"
                    if conflicts is None:
                        raise ValueError(message)
                    conflicts[code] = message
                    continue
                duplicated[code] = amount * (len(matches) - 1)
                display = amount * len(matches)
                explanation = (
                    "每个组成商品展示完整买家应付，去重金额按原订单一次计算；非实付或退款后净额"
                )
            records.append(
                {
                    "kind": kind,
                    "code": code,
                    "quantity": str(quantity),
                    "payable": str(amount),
                    "display": str(display),
                    "rows": [row.source.row for row in rows],
                    "source": Path(rows[0].source.file).name,
                    "evidence": rule["evidence"],
                    "workbook_sha256": rule.get("workbook_sha256", ""),
                    "explanation": explanation,
                }
            )
    return gifts, duplicated, records
