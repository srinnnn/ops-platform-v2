from __future__ import annotations

from collections.abc import Iterable
from datetime import date, datetime, time
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any


class ReaderError(ValueError):
    pass


def normalized_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def as_identifier(value: Any, field: str, row: int) -> str:
    result = normalized_text(value)
    if not result:
        raise ReaderError(f"第 {row} 行 {field} 为空")
    return result


def as_decimal(value: Any, field: str, row: int, default: Decimal | None = None) -> Decimal:
    if value is None or normalized_text(value) in {"", "-", "--"}:
        if default is not None:
            return default
        raise ReaderError(f"第 {row} 行 {field} 为空")
    try:
        number = Decimal(str(value).replace(",", "").replace("¥", "").strip())
    except InvalidOperation as exc:
        raise ReaderError(f"第 {row} 行 {field} 不是合法数字：{value!r}") from exc
    if not number.is_finite():
        raise ReaderError(f"第 {row} 行 {field} 必须为有限数字：{value!r}")
    return number


def as_int(value: Any, field: str, row: int, default: int | None = None) -> int:
    if value is None or normalized_text(value) in {"", "-", "--"}:
        if default is not None:
            return default
        raise ReaderError(f"第 {row} 行 {field} 为空")
    number = as_decimal(value, field, row)
    if number != number.to_integral_value():
        raise ReaderError(f"第 {row} 行 {field} 必须为整数：{value!r}")
    return int(number)


def as_date(value: Any, field: str, row: int) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = normalized_text(value)
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y%m%d", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            pass
    raise ReaderError(f"第 {row} 行 {field} 不是合法日期：{value!r}")


def as_datetime(value: Any, field: str, row: int) -> datetime:
    if isinstance(value, datetime):
        return value
    if isinstance(value, date):
        return datetime.combine(value, time.min)
    text = normalized_text(value)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%Y-%m-%d", "%Y/%m/%d"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            pass
    raise ReaderError(f"第 {row} 行 {field} 不是合法时间：{value!r}")


def as_rate(value: Any, field: str, row: int) -> Decimal | None:
    text = normalized_text(value)
    if text in {"", "-", "--"}:
        return None
    if text.endswith("%"):
        return as_decimal(text[:-1], field, row) / Decimal("100")
    number = as_decimal(value, field, row)
    return number / Decimal("100") if number > 1 else number


def header_index(headers: Iterable[Any]) -> dict[str, int]:
    return {
        normalized_text(value): index
        for index, value in enumerate(headers)
        if normalized_text(value)
    }


def require_headers(index: dict[str, int], required: Iterable[str], path: Path) -> None:
    missing = [name for name in required if name not in index]
    if missing:
        raise ReaderError(f"{path.name} 缺少字段：{', '.join(missing)}")
