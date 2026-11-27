"""Approved deferrals preserve unresolved amounts without inventing allocations."""

from __future__ import annotations

import os
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml

from ..core.models import ChildOrderRecord, Issue, Severity


def business_issue_policy() -> dict[str, Any]:
    root = Path(
        os.environ.get("BIORE_CONFIG_ROOT", str(Path(__file__).resolve().parents[3] / "config"))
    )
    return dict(yaml.safe_load((root / "deferred_business_issues.yaml").read_text("utf-8")))


def blocks_next(pending: dict[str, Any], policy: dict[str, Any]) -> bool:
    """Only migrate old SKU blocks when their archived evidence can be traced."""
    if (
        pending.get("kind") == "unmapped_sku"
        and policy.get("enabled") is True
        and policy.get("allow_carry_forward") is True
        and policy.get("required_before_next") is False
    ):
        try:
            values = (Decimal(str(pending["quantity"])), Decimal(str(pending["amount"])))
            sources = pending["sources"]
            if (
                all(value.is_finite() for value in values)
                and isinstance(sources, list)
                and sources
                and all(s.get("file") and s.get("sheet") and s.get("row") for s in sources)
            ):
                return False
        except (KeyError, TypeError, ValueError, ArithmeticError):
            pass
        return True
    return (
        pending.get("required_before_next") is not False
        or policy.get("required_before_next") is not False
    )


def reconciliation_issue(code: str, message: str, key: str, sources: list[dict[str, Any]]) -> Issue:
    policy = business_issue_policy()["source_reconciliation"]
    return Issue(
        code=code,
        severity=Severity.WARNING,
        message=message,
        pending={
            "kind": "source_reconciliation",
            "key": key,
            "label": policy["label"],
            "amount": "0",
            "quantity": "0",
            "sources": sources,
            "required_before_next": False,
            "affected_outputs": policy["affected_outputs"],
            "next_report_basis": policy["next_report_basis"],
            "action": policy["action"],
        },
    )


def unmapped_issues(
    orders: list[ChildOrderRecord],
    codes: set[str],
    split_errors: dict[str, Decimal] | None = None,
    conflicts: dict[str, str] | None = None,
) -> list[Issue]:
    policy = business_issue_policy()["unmapped_sku"]
    if not isinstance(policy.get("required_before_next"), bool):
        raise ValueError("SKU待处理规则必须明确声明是否影响下一期")
    result = []
    for code in sorted(codes):
        rows = [row for row in orders if row.merchant_code == code]
        amount = sum((row.buyer_payable_amount for row in rows), Decimal("0"))
        quantity = sum((row.quantity for row in rows), Decimal("0"))
        title = next((row.product_title for row in rows if row.product_title), "")
        sources = [
            {**row.source.model_dump(mode="json"), "file": Path(row.source.file).name}
            for row in rows
        ]
        enabled = policy.get("enabled") is True
        split = (split_errors or {}).get(code)
        conflict = (conflicts or {}).get(code)
        reason = conflict or (
            f"金额拆分比例合计为{split}，规则待确认" if split is not None else "未映射SKU"
        )
        result.append(
            Issue(
                code=(
                    "SKU_RULE_CONFLICT_QUARANTINED"
                    if conflict
                    else "SKU_SPLIT_QUARANTINED"
                    if split is not None
                    else "UNMAPPED_MERCHANT_CODE"
                ),
                severity=Severity.WARNING if enabled else Severity.ERROR,
                message=(
                    f"商家编码{code or '（空）'}{reason}：{len(rows)}行、数量{quantity}、"
                    f"待归属金额{amount}元，商品：{title}。"
                    + (
                        "已保留原始订单，品类及SKU汇总仅含已映射部分，待确认后重算。"
                        if enabled
                        else "请确认SKU归属后重新制作。"
                    )
                ),
                source=rows[0].source if rows else None,
                pending={
                    "kind": "unmapped_sku",
                    "key": code,
                    "label": policy["label"],
                    "amount": str(amount),
                    "quantity": str(quantity),
                    "row_count": len(rows),
                    "title": title,
                    "product_ids": sorted({row.product_id for row in rows}),
                    "sources": sources,
                    "required_before_next": policy["required_before_next"],
                    "affected_outputs": policy["affected_outputs"],
                    "next_report_basis": policy["next_report_basis"],
                    "action": policy["action"],
                }
                if enabled
                else None,
            )
        )
    return result
