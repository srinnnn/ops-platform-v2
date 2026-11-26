from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal

from .sku_engine import SkuResult


@dataclass(frozen=True)
class CategoryResult:
    category: str
    quantity: Decimal
    amount: Decimal


def aggregate_categories(rows: Iterable[SkuResult]) -> dict[str, CategoryResult]:
    quantities: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
    amounts: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
    for row in rows:
        quantities[row.category] += row.quantity
        amounts[row.category] += row.amount
    return {
        category: CategoryResult(category, quantities[category], amounts[category])
        for category in quantities.keys() | amounts.keys()
    }


def aggregate_category_groups(
    rows: Iterable[SkuResult], groups: dict[str, set[str]]
) -> tuple[dict[str, CategoryResult], set[str]]:
    quantities: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
    amounts: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
    unmatched: set[str] = set()
    category_to_group = {
        category: group for group, categories in groups.items() for category in categories
    }
    for row in rows:
        group = category_to_group.get(row.category)
        if group is None:
            unmatched.add(row.category)
            continue
        quantities[group] += row.quantity
        amounts[group] += row.amount
    results = {group: CategoryResult(group, quantities[group], amounts[group]) for group in groups}
    return results, unmatched
