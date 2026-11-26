from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from .models import ChildOrderRecord


@dataclass(frozen=True)
class MerchantCodeAggregate:
    merchant_code: str
    quantity: Decimal
    payable_amount: Decimal


def aggregate_by_merchant_code(
    orders: Iterable[ChildOrderRecord], report_date: date
) -> dict[str, MerchantCodeAggregate]:
    quantities: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
    amounts: dict[str, Decimal] = defaultdict(lambda: Decimal("0"))
    for order in orders:
        if order.payment_time.date() != report_date:
            continue
        quantities[order.merchant_code] += order.quantity
        amounts[order.merchant_code] += order.buyer_payable_amount
    return {
        code: MerchantCodeAggregate(code, quantities[code], amounts[code])
        for code in quantities.keys() | amounts.keys()
    }
