"""Compare the selected workbook rows with the designated promotion, in Shanghai wall time."""
from collections import defaultdict
from datetime import datetime
import re


_DAY = r'(?:(\d{4})[./-])?(\d{1,2})[./-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?'
_WINDOW = re.compile(_DAY + r'\s*(?:-|–|—|~|～|至|到)\s*' + _DAY, re.ASCII)


def _moment(parts, year, *, end=False):
    y, m, d, hour, minute, second = parts
    if hour is None:
        hour, minute, second = (23, 59, 59) if end else (0, 0, 0)
    return datetime(int(y or year), int(m), int(d), int(hour), int(minute), int(second or 0))


def _expected(value, actual_year):
    match = _WINDOW.fullmatch(value)
    if not match:
        return None
    first, last = match.groups()[:6], match.groups()[6:]
    try:
        # A range without years refers to the target promotion's start year.
        # December–January is the only implicit year change.
        if not first[0] and last[0]:
            return None
        start = _moment(first, actual_year)
        roll = start.month == 12 and int(last[1]) == 1
        end = _moment(last, start.year + int(roll), end=True)
        return (start, end) if start <= end else None
    except ValueError:
        return None


def period_groups(codes, periods):
    groups = defaultdict(dict)
    for code, value in zip(codes, periods, strict=True):
        groups[value][code] = None
    return groups


def preview_periods(row):
    if isinstance(row, dict):
        if row.get('periods') is None:
            return []
        groups = period_groups(row['codes'], row['periods'])
    elif row.periods is None:
        return []
    else:
        groups = period_groups(row.codes, row.periods)
    return [dict(value=value, count=len(products)) for value, products in groups.items()]


def check_periods(rows, codes, target):
    """A missing product is a membership mismatch, not an incorrect promotion date."""
    participating = set(codes)
    actual = datetime.fromisoformat(target.start), datetime.fromisoformat(target.effective_end)
    grouped = defaultdict(dict)
    for row in rows:
        periods = row.get('periods')
        if periods is None:
            periods = [''] * len(row['codes'])
        for code, value in zip(row['codes'], periods, strict=True):
            if code in participating:
                grouped[value][code] = None
    groups = []
    for value, items in grouped.items():
        expected = _expected(value, actual[0].year)
        status = ('NOT_PROVIDED' if not value else 'UNCONFIRMED' if target.deadline_status == 'UNCONFIRMED' or not expected
                  else 'MATCH' if expected == actual else 'MISMATCH')
        groups.append(dict(value=value, status=status, codes=list(items)))
    return groups
