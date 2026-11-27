from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from datetime import date
from decimal import Decimal
from typing import Protocol

from .models import Issue, Severity


class DatedRecord(Protocol):
    report_date: date


def validate_report_dates(
    records: Iterable[DatedRecord], expected: date, source_code: str
) -> list[Issue]:
    mismatches = Counter(record.report_date for record in records if record.report_date != expected)
    if not mismatches:
        return []
    detail = ", ".join(f"{key.isoformat()}×{count}" for key, count in sorted(mismatches.items()))
    return [
        Issue(
            code="INPUT_DATE_MISMATCH",
            severity=Severity.ERROR,
            message=f"{source_code} 包含非报告日数据：{detail}；预期 {expected.isoformat()}",
        )
    ]


def validate_unique_ids(ids: Iterable[str], source_code: str) -> list[Issue]:
    counts = Counter(value for value in ids if value)
    duplicates = [value for value, count in counts.items() if count > 1]
    if not duplicates:
        return []
    sample = ", ".join(duplicates[:10])
    return [
        Issue(
            code="DUPLICATE_BUSINESS_KEY",
            severity=Severity.ERROR,
            message=f"{source_code} 存在重复主键 {len(duplicates)} 个，示例：{sample}",
        )
    ]


def validate_amount_balance(
    left: Decimal,
    right: Decimal,
    tolerance: Decimal = Decimal("0.01"),
    code: str = "AMOUNT_MISMATCH",
) -> list[Issue]:
    difference = abs(left - right)
    if difference <= tolerance:
        return []
    return [
        Issue(
            code=code,
            severity=Severity.ERROR,
            message=f"金额不平：{left} 与 {right} 相差 {difference}，容差 {tolerance}",
        )
    ]
