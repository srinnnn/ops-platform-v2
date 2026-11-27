from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from decimal import Decimal

from .models import ParentOrderRecord


@dataclass(frozen=True)
class ShoppingCardResult:
    principal_amount: Decimal
    item_quantity: Decimal
    matched_order_ids: tuple[str, ...]


def extract_principal(text: str, patterns: Sequence[str]) -> Decimal | None:
    if "购物金充值本金" not in text:
        return None
    for pattern in patterns:
        match = re.search(pattern, text)
        if match:
            return Decimal(match.group(1).replace(",", ""))
    numbers = re.findall(r"(?:\d[\d,]*)(?:\.\d+)?", text)
    if len(numbers) == 1:
        return Decimal(numbers[0].replace(",", ""))
    return None


def calculate_shopping_card(
    orders: Iterable[ParentOrderRecord], patterns: Sequence[str]
) -> ShoppingCardResult:
    amount = Decimal("0")
    quantity = Decimal("0")
    matched: list[str] = []
    for order in orders:
        principal = extract_principal(order.shopping_card_info, patterns)
        if principal is None:
            continue
        amount += principal
        quantity += order.item_quantity
        matched.append(order.order_id)
    return ShoppingCardResult(amount, quantity, tuple(matched))
