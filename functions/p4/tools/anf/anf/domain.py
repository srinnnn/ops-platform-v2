from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from itertools import combinations

STORE_NAME = "ANF微信小程序旗舰店"
BRAND_STORES = {"ANF": STORE_NAME, "HCO": "HCO微信小程序旗舰店"}
SHANGHAI = timezone(timedelta(hours=8), "Asia/Shanghai")
ACTIVE_STATUSES = frozenset({"审核通过", "生效中"})


class ReviewError(ValueError):
    """Invalid workbook or business input; never a successful empty result."""


class CollectionError(RuntimeError):
    """Incomplete or changed source contract."""


class LoginRequired(CollectionError):
    """The operator must log in in the dedicated browser."""


def store_for_brand(brand: str) -> str:
    if brand not in BRAND_STORES:
        raise ReviewError("品牌必须为 ANF 或 HCO")
    return BRAND_STORES[brand]


def normalize_product_code(value: object) -> str:
    if not isinstance(value, str) or not value.strip() or value.startswith("#"):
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


@dataclass(frozen=True)
class Activity:
    activity_id: str
    name: str
    status: str
    start: datetime
    end: datetime
    label: str
    stores: tuple[str, ...]

    def __post_init__(self):
        if not self.activity_id or not isinstance(self.label, str) or not self.stores:
            raise ReviewError("活动 ID、展示标签字段和适用店铺必须明确")
        if self.start.tzinfo is None or self.end.tzinfo is None or self.start > self.end:
            raise ReviewError("活动日期必须包含时区，且开始时间不得晚于结束时间")

    def public(self) -> dict:
        return {"activity_id": self.activity_id, "name": self.name, "status": self.status,
                "start": self.start.isoformat(), "end": self.end.isoformat(),
                "label": self.label, "stores": list(self.stores)}


def find_label_conflicts(activities: list[Activity], collected_at: datetime, brand: str = "ANF") -> list[dict]:
    store = store_for_brand(brand)
    if collected_at.tzinfo is None:
        raise ReviewError("采集时刻必须包含时区")
    if len({a.activity_id for a in activities}) != len(activities):
        raise ReviewError("活动列表包含重复活动 ID，无法证明完整性")
    eligible = [a for a in activities if a.status in ACTIVE_STATUSES and a.end >= collected_at
                and store in a.stores and a.label.strip()]
    conflicts = []
    for a, b in combinations(sorted(eligible, key=lambda x: x.activity_id), 2):
        start, end = max(a.start, b.start), min(a.end, b.end)
        if a.label.strip() == b.label.strip() and start <= end:
            conflicts.append({"activity_ids": [a.activity_id, b.activity_id], "store": store,
                              "label": a.label.strip(), "activities": [a.public(), b.public()],
                              "overlap_start": start.isoformat(), "overlap_end": end.isoformat()})
    return conflicts
