"""Pure M48 clearance rules from v2026.12.17-m48. No UI or browser dependencies."""

import re

MAX_BATCH_SIZE = 2000
RULE_VERSION = "afhco-m48-clearance-v1"


KIC_FORMAT = re.compile(r"KIC_[0-9]+-[0-9]+-[0-9]+-[0-9]+")


HCO_BRANDS = {"HOL", "HCO", "Gilly Hicks", "GHS", "Hco", "Social Tourist", "YPB"}


BATCH_ORDER = ("ANF女", "ANF男", "HCO女", "HCO男")


def classify_row(line, row):
    code, brand, gender, label = (row.get(key) for key in ('商品编号', 'Brand2', '性别', '时间备注'))
    if not isinstance(code, str) or not KIC_FORMAT.fullmatch(code):
        raise ValueError(f'价格表第 {line} 行商品编号格式异常：{code!r}')
    # YPB occurs in both channels in the supplied sheet. The sheet's explicit
    # batch label plus gender resolves it, while other brands must agree.
    if gender not in {'女', '男'} or label not in BATCH_ORDER or not label.endswith(gender):
        raise ValueError(f'价格表第 {line} 行无法归组：{code}，时间备注={label!r}，性别={gender!r}')
    if brand == 'YPB':
        pass
    elif brand == 'ANF' and label.startswith('ANF'):
        pass
    elif brand in HCO_BRANDS and label.startswith('HCO'):
        pass
    else:
        raise ValueError(f'价格表第 {line} 行品牌和时间备注不一致：{code}，{brand!r}，{label!r}')
    return label


def eligibility(row):
    if row.get('RP/RL') != 'RL':
        return 'RP/RL 不为 RL'
    if row.get('在售款') in (None, '') and row.get('库存') == 0:
        return '在售款为空且库存为 0'
    return None


def build_pool(rows, only_marked_new: bool):
    groups = {label: [] for label in BATCH_ORDER}
    assignments = {}
    statuses = {}
    for _, row in rows:
        code = row.get('商品编号')
        if isinstance(code, str): statuses.setdefault(code, set()).add(row.get('RP/RL'))
    for line, row in rows:
        if only_marked_new and row.get('sale专区') != 'Y-新增':
            continue
        if eligibility(row):
            continue
        label = classify_row(line, row)
        code = row['商品编号']
        if 'RP' in statuses.get(code, set()):
            raise ValueError(f'{code} 同时出现 RP 和 RL，无法确认资格')
        if code in assignments and assignments[code] != label:
            raise ValueError(f'{code} 有多个归属：{assignments[code]}、{label}')
        if code not in assignments:
            groups[label].append(code)
            assignments[code] = label
    return groups


def resolve_supplements(rows, kics):
    indexed = {}
    wanted = set(kics)
    for line, row in rows:
        if row.get('商品编号') in wanted:
            indexed.setdefault(row['商品编号'], []).append((line, row))
    missing, rejected, result = [], [], {}
    for code in dict.fromkeys(kics):
        matches = indexed.get(code, [])
        if not matches:
            missing.append(code)
            continue
        reasons = sorted({eligibility(row) for _, row in matches if eligibility(row)})
        if reasons:
            rejected.append(f"{code}（{'、'.join(reasons)}）")
            continue
        labels = {classify_row(line, row) for line, row in matches}
        if len(labels) != 1:
            rejected.append(f'{code}（多个渠道或性别归属：{sorted(labels)}）')
            continue
        result[code] = next(iter(labels))
    errors = []
    if missing: errors.append('无法核验补品（价格表无此 KIC，渠道、性别、RL、在售和库存均无法核验）：' + '、'.join(missing))
    if rejected: errors.append('补品不合格：' + '、'.join(rejected))
    if errors: raise ValueError('；'.join(errors))
    return result


def apply_adjustments(base, supplements, exclusions):
    base = list(dict.fromkeys(base))
    base_set = set(base)
    additions = [x for x in dict.fromkeys(supplements) if x not in base_set]
    duplicate = [x for x in dict.fromkeys(supplements) if x in base_set]
    union = base + additions
    union_set = set(union)
    removed = [x for x in dict.fromkeys(exclusions) if x in union_set]
    unknown = [x for x in dict.fromkeys(exclusions) if x not in union_set]
    removed_set = set(removed)
    kept = [x for x in union if x not in removed_set]
    stats = {'base':len(base), 'supplement_submitted':len(supplements), 'supplement_duplicate':len(duplicate),
             'supplement_added':len(additions), 'exclusion_submitted':len(exclusions),
             'excluded':len(removed), 'exclusion_unknown':len(unknown),
             'supplement_excluded':len(set(supplements)&removed_set), 'final':len(kept),
             'unknown_codes':unknown, 'supplement_codes':list(supplements), 'exclusion_codes':list(exclusions)}
    return kept, stats
