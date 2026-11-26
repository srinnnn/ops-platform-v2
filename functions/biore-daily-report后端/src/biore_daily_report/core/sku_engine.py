from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal

from .models import ChildOrderRecord, SkuMapping


@dataclass(frozen=True)
class SkuResult:
    barcode: str
    category: str
    quantity: Decimal
    amount: Decimal
    mapping_key: str


def calculate_skus(
    orders: Iterable[ChildOrderRecord],
    mappings: Iterable[SkuMapping],
    excluded_product_ids: set[str] | None = None,
) -> tuple[list[SkuResult], set[str]]:
    excluded = excluded_product_ids or set()
    order_rows = [row for row in orders if row.product_id not in excluded]
    results: list[SkuResult] = []
    mapped_codes: set[str] = set()
    for mapping in mappings:
        candidates = {mapping.primary_code} if mapping.primary_code else set()
        if mapping.fallback_code:
            candidates.add(mapping.fallback_code)
        matched = [row for row in order_rows if row.merchant_code in candidates]
        if not matched:
            continue
        raw_quantity = sum((row.quantity for row in matched), Decimal("0"))
        raw_amount = sum((row.buyer_payable_amount for row in matched), Decimal("0"))
        results.append(
            SkuResult(
                barcode=mapping.barcode,
                category=mapping.category,
                quantity=mapping.quantity_multiplier * raw_quantity,
                amount=raw_amount / mapping.amount_divisor,
                mapping_key=mapping.primary_code,
            )
        )
        mapped_codes.update(row.merchant_code for row in matched)
    all_codes = {
        row.merchant_code
        for row in order_rows
        if row.product_id not in excluded
    }
    return results, all_codes - mapped_codes


def amount_share_totals(
    mappings: Iterable[SkuMapping], merchant_codes: set[str]
) -> dict[str, Decimal]:
    totals = {code: Decimal("0") for code in merchant_codes}
    for mapping in mappings:
        for code in {mapping.primary_code, mapping.fallback_code}:
            if code and code in totals:
                totals[code] += Decimal("1") / mapping.amount_divisor
    return totals
