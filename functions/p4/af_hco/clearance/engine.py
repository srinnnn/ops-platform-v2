"""M48 clearance plans derived solely from a local workbook."""
from datetime import date
from hashlib import sha256
import re

from ..domain import ReviewError
from .workbooks import records

PRICE_COLUMNS = ("商品编号", "Brand2", "时间备注", "性别", "生效时间", "RP/RL", "在售款", "库存", "sale专区")
CATEGORY_COLUMNS = ("品牌", "分类ID", "分类名称", "状态", "同步状态", "商品数", "商品编号")
HCO_LABELS = {"HOL", "HCO", "Gilly Hicks", "GHS", "Hco", "Social Tourist"}
BATCH_SIZE = 2000


def product(row, line):
    code = row["商品编号"]
    if not isinstance(code, str) or len(code) > 64 or not re.fullmatch(r"KIC_[0-9]+-[0-9]+-[0-9]+-[0-9]+", code):
        raise ReviewError(f"请核对第 {line} 行商品编号，应为 KIC_数字-数字-数字-数字。")
    return code


def price_pool(data, brand, gender, mode):
    group = brand + gender
    members, excluded = [], []
    assignments, regular = {}, set()
    for line, row in records(data, "资料表", 3, PRICE_COLUMNS):
        label, flag = row["时间备注"], row["RP/RL"]
        stock, sale = row["库存"], row["在售款"]
        if not row["商品编号"] and flag != "RL":
            continue
        code = product(row, line)
        if flag == "RP":
            regular.add(code)
        selected = mode == "rebuild" or row["sale专区"] == "Y-新增"
        if (flag not in ("RL", "RP", "", None)
                or stock is not None and (type(stock) is not int or abs(stock) > 10**9)
                or sale is not None and (not isinstance(sale, str) or len(sale) > 50)):
            raise ReviewError(f"请核对第 {line} 行的 RP/RL、在售款和库存，库存须为整数或留空。")
        source, sex = row["Brand2"], row["性别"]
        # YPB is shared. The explicit group and gender must still agree.
        if (sex not in ("男", "女") or label not in ("ANF" + sex, "HCO" + sex)
                or source != "YPB" and not (source == "ANF" and label.startswith("ANF")
                                            or source in HCO_LABELS and label.startswith("HCO"))):
            raise ReviewError(f"请核对第 {line} 行的 Brand2、性别和时间备注，三者须属于同一组。")
        if not selected:
            continue
        reason = None
        if flag != "RL":
            reason = "RP/RL 不为 RL"
        elif not sale and stock == 0:
            reason = "在售款为空且库存为 0"
        elif code in assignments:
            if assignments[code] != label:
                raise ReviewError(f"第 {line} 行商品有多个归属，请核对时间备注和性别。")
            reason = "商品编号重复，已保留首次出现的记录"
        else:
            assignments[code] = label
        if label == group:
            if reason:
                excluded.append(dict(source_row=line, code=code, reason=reason))
            else:
                members.append(code)
    if regular.intersection(assignments):
        raise ReviewError("同一商品同时出现 RP 与 RL，请统一价格标记后重新预览。")
    return members, excluded, []


def merge_pool(data, brand, gender, target):
    groups, seen, members, excluded = {}, set(), [], []
    for line, row in records(data, "分类明细", 1, CATEGORY_COLUMNS):
        name, key, count = row["分类名称"], row["分类ID"], row["商品数"]
        if row["品牌"] != brand:
            raise ReviewError(f"第 {line} 行不属于当前店铺，请仅上传当前品牌的分类明细。")
        if not isinstance(name, str) or not name.strip() or len(name) > 200:
            raise ReviewError(f"请核对第 {line} 行的分类名称。")
        name = name.strip()
        if name in (target, "TEST " + target):
            raise ReviewError("目标分类已存在，请核对日期与分类名称。")
        if "全部整合" not in name and "新增" not in name:
            continue
        if ("男" in name) == ("女" in name):
            raise ReviewError(f"第 {line} 行分类性别不明确，请核对名称。")
        if gender not in name:
            continue
        if (not isinstance(key, (str, int)) or isinstance(key, bool) or not str(key).strip()
                or len(str(key)) > 128 or type(count) is not int or not 0 <= count <= 15000
                or row["状态"] != "VALID" or row["同步状态"] != "SYNCED"):
            raise ReviewError(f"请核对第 {line} 行的分类ID、商品数、有效状态与同步状态。")
        key = str(key).strip()
        group = groups.setdefault(key, dict(id=key, name=name, member_count=count, codes=set()))
        if len(groups) > 300 or group["name"] != name or group["member_count"] != count:
            raise ReviewError(f"请核对第 {line} 行分类信息，同一分类须一致，最多 300 个分类。")
        if count == 0 and not row["商品编号"] and "全部整合" not in name:
            continue
        code = product(row, line)
        if code in group["codes"]:
            raise ReviewError(f"第 {line} 行商品在同一分类内重复，请核对原表。")
        group["codes"].add(code)
        if code in seen:
            excluded.append(dict(source_row=line, code=code, reason="跨分类重复，已保留首次出现的记录"))
        else:
            seen.add(code)
            members.append(code)
    for group in groups.values():
        if len(group.pop("codes")) != group["member_count"]:
            raise ReviewError(f"分类“{group['name']}”的商品数与明细不一致，请核对原表。")
    return members, excluded, list(groups.values())


def calculate(data, brand, mode, gender, category_date):
    if mode not in ("new", "merge", "rebuild") or gender not in ("男", "女"):
        raise ReviewError("请选择清仓模式和性别。")
    try:
        day = date.fromisoformat(category_date)
        if day.isoformat() != category_date:
            raise ValueError
    except (TypeError, ValueError) as exc:
        raise ReviewError("请填写有效的分类日期。") from exc
    suffix = f"新增 {brand} {gender}装" if mode == "new" else f"全部整合 {gender}"
    target = f"{day:%m%d} {suffix}"
    if mode == "merge":
        members, excluded, categories = merge_pool(data, brand, gender, target)
    else:
        members, excluded, categories = price_pool(data, brand, gender, mode)
    if not members:
        raise ReviewError("未找到符合条件的商品，请核对品牌、性别、模式和原表。")
    return dict(mode=mode, gender=gender, category_date=category_date, target_category=target,
                channel="unex2" if brand == "ANF" else "hco", rule_version="afhco-m48-clearance-v1",
                member_count=len(members), excluded_count=len(excluded), excluded_rows=excluded,
                members_sha256=sha256("\n".join(sorted(members)).encode()).hexdigest(),
                batches=[members[i:i + BATCH_SIZE] for i in range(0, len(members), BATCH_SIZE)],
                categories=categories)
