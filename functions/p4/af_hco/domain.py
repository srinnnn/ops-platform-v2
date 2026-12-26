"""AF/HCO product membership and cumulative stage rules."""
from collections import Counter

AF_BRAND_ID = "e4df136a99874a164cf5910e8f8921c9"
HCO_BRAND_ID = "ac21743329a6a4f80f7be4438c19c5ef"
APPLICATION_ID = "p4-anf-hco-review"
BRAND_SHOPS = {"ANF": "ANF0S01", "HCO": "HCO0S01"}
BRAND_IDS = {"ANF": AF_BRAND_ID, "HCO": HCO_BRAND_ID}


class ReviewError(ValueError):
    """Invalid workbook or business input."""


def normalize_product_code(value: object) -> str:
    if not isinstance(value, str) or not value.strip() or value.strip().startswith("#"):
        raise ReviewError("商品编号必须是非空文本，不能使用数值、空值或公式错误")
    return value.strip()


def compare_products(sheet_name: str, file_codes: list[str] | tuple[str, ...], backend_codes: list[str]) -> dict:
    expected = Counter(normalize_product_code(v) for v in file_codes)
    actual = Counter(normalize_product_code(v) for v in backend_codes)
    if not expected:
        raise ReviewError("所选工作表没有符合筛选条件的有效商品")
    missing = sorted(expected.keys() - actual.keys())
    extra = sorted(actual.keys() - expected.keys())
    return {
        "sheet_name": sheet_name, "status": "MISMATCH" if missing or extra else "MATCH",
        "file_product_rows": sum(expected.values()), "file_unique_count": len(expected),
        "backend_record_count": sum(actual.values()), "backend_unique_count": len(actual),
        "matched_count": len(expected.keys() & actual.keys()),
        "file_duplicate_count": sum(v-1 for v in expected.values()),
        "backend_duplicate_count": sum(v-1 for v in actual.values()),
        "file_duplicates": {k: v for k, v in expected.items() if v > 1},
        "backend_duplicates": {k: v for k, v in actual.items() if v > 1},
        "missing_in_activity": missing, "extra_in_activity": extra,
    }


def compare_stage_products(sheet_name: str, baseline_sheet: str, baseline_codes: list[str] | tuple[str, ...],
                           current_codes: list[str] | tuple[str, ...], new_codes: list[str] | tuple[str, ...],
                           backend_codes: list[str]) -> dict:
    """Additive stage contract: baseline union marked additions must equal current RL list."""
    baseline = {normalize_product_code(v) for v in baseline_codes}
    current = {normalize_product_code(v) for v in current_codes}
    marked = {normalize_product_code(v) for v in new_codes}
    if not baseline or not baseline_sheet or baseline_sheet == sheet_name:
        raise ReviewError('累计核对必须选择独立且非空的基准工作表')
    if not marked <= current:
        raise ReviewError('新增标记包含当前筛选清单外的商品')
    expected = baseline | marked
    if expected != current:
        raise ReviewError(f'累计口径与当前筛选全表不符：未标记新增 {len(current-expected)}，基准商品退出 {len(baseline-current)}；需确认后再复核')
    result = compare_products(sheet_name, current_codes, backend_codes)
    actual = {normalize_product_code(v) for v in backend_codes}
    added = marked - baseline
    result['stage'] = {
        'baseline_sheet': baseline_sheet, 'baseline_product_rows': len(baseline_codes),
        'baseline_unique_count': len(baseline), 'baseline_duplicate_count': len(baseline_codes)-len(baseline),
        'marker_unique_count': len(marked), 'carried_marker_count': len(marked & baseline),
        'new_unique_count': len(added), 'cumulative_unique_count': len(expected),
        'matched_new_count': len(added & actual), 'matched_baseline_count': len(baseline & actual),
        'missing_new': sorted(added-actual), 'missing_baseline': sorted(baseline-actual),
    }
    return result
