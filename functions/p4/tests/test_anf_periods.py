from types import SimpleNamespace

import pytest

from p4.anf_periods import check_periods, preview_periods


def window(start='2026-12-18 00:00:00', end='2026-12-20 23:59:59'):
    return SimpleNamespace(start=start, end=end)


def test_periods_are_grouped_before_deduplication_and_only_compared_for_participants():
    row = dict(codes=['A', 'B', 'A', 'A', 'C'], periods=[
        '12.18-12.20', '12.18-12.20', '12.18-12.20', '12.18-12.22', '12.18-12.22'])
    assert preview_periods(SimpleNamespace(**row)) == [
        dict(value='12.18-12.20', count=2), dict(value='12.18-12.22', count=2)]
    assert check_periods([row, row], ['A','C','D'], window()) == [
        dict(value='12.18-12.20', status='MATCH', codes=['A']),
        dict(value='12.18-12.22', status='MISMATCH', codes=['A','C'])]
    assert check_periods([row], ['D'], window()) == []


@pytest.mark.parametrize('value,status', [
    ('2026.12.18-2026.12.20', 'MATCH'), ('12.18 - 12.20', 'MATCH'),
    ('2026-12-18 至 2026-12-20', 'MATCH'), ('12/18~12/20', 'MATCH'),
    ('12.18 00:00-12.20 23:59:59', 'MATCH'), ('12.18 00:00-12.20 23:59', 'MISMATCH'),
    ('2025.12.18-2025.12.20', 'MISMATCH'), ('12.18-12.22', 'MISMATCH'),
    ('12.20-12.18', 'UNCONFIRMED'), ('2.29-3.01', 'UNCONFIRMED'),
    ('待定', 'UNCONFIRMED'), ('', 'NOT_PROVIDED')])
def test_expected_promotion_period(value, status):
    result = check_periods([dict(codes=['X'],periods=[value])], ['X'], window())
    assert result == [dict(value=value, status=status, codes=['X'])]


def test_missing_period_column_does_not_suppress_other_sheets_or_assume_a_match():
    rows = [dict(codes=['X']), dict(codes=['Y'], periods=['12.18-01.03'])]
    result = check_periods(rows, ['X','Y'], window(end='2027-01-03 23:59:59'))
    assert result == [dict(value='', status='NOT_PROVIDED', codes=['X']),
                      dict(value='12.18-01.03', status='MATCH', codes=['Y'])]
