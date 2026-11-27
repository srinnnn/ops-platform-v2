"""Excel WEEKNUM(...,2) calendar, including cross-year aliases and leap-year week 54."""

from __future__ import annotations

from datetime import date, timedelta


def week_number(day: date) -> int:
    first = date(day.year, 1, 1)
    return ((day - first).days + first.weekday()) // 7 + 1


def week_calendar(year: int) -> list[tuple[int, int, date]]:
    result = {}
    day = date(year, 1, 1)
    while day.year == year:
        result[week_number(day)] = day - timedelta(days=day.weekday())
        day += timedelta(days=1)
    return [(year, week, start) for week, start in sorted(result.items())]
