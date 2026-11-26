from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal


@dataclass(frozen=True)
class ReconciliationResult:
    left: Decimal
    right: Decimal
    difference: Decimal
    within_tolerance: bool


def reconcile(
    left: Decimal, right: Decimal, tolerance: Decimal = Decimal("0.01")
) -> ReconciliationResult:
    difference = left - right
    return ReconciliationResult(left, right, difference, abs(difference) <= tolerance)
