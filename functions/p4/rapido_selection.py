"""P4 comparison of validated, selected items. Explicit exclusions are a separate fact."""

from datetime import datetime

from .rapido_promotion import _codes, _time, compare_promotion


def _compare_settings(content, actual, captured_at):
    standard = content["standard"]
    result = compare_promotion(standard, actual, complete=True)
    # A partial comparison has no whole-promotion verdict.
    del result["outcome"]
    # A stopped activity after expiry does not establish its state during the promotion.
    try:
        captured = datetime.fromisoformat(captured_at.replace("Z", "+00:00")) if isinstance(captured_at, str) else None
    except ValueError:
        captured = None
    end = _time(actual.get("ends_at"))
    if not captured or not captured.tzinfo:
        result["issues"].append("采集时间无法核实，请重新获取活动设置。")
    elif actual.get("enabled") is False and end and captured > end:
        result["differences"] = [d for d in result["differences"] if d["field"] != "活动启用"]
        result["issues"].append("采集时活动已结束且关闭，档期内启用状态待核实。")
    if content.get("exclusion") == "UNKNOWN":
        result["issues"].append("标准文件尚未确认排除范围。")
    if actual.get("scope") != standard.get("scope"):
        result["issues"].append("商品范围不同，无法逐个判断应参加而未参加的货号。")
    return result


def compare_selection(content, actual, captured_at):
    result = _compare_settings(content, actual, captured_at)
    result["excluded_selected"] = sorted(set(content["excluded_codes"]).intersection(actual["codes"] or ()))
    result["issues"].append("商家排除清单未单独核验。")
    return result


def _exclusions(content, all_goods, selected, excluded_codes, result):
    # Not appearing among selected items does not prove explicit exclusion.
    issues, differences = result["issues"], result["differences"]
    status = content.get("exclusion")
    wanted, valid = _codes({"codes": content.get("excluded_codes")}, "标准排除清单", issues)
    result["excluded_selected"] = []
    if not valid or status not in ("LIST", "NONE", "UNKNOWN") or bool(wanted) != (status == "LIST"):
        issues.append("标准的排除情况与清单不符，请核实标准文件。")
        return "标准排除清单待核实。"
    required = content["standard"].get("codes") or []
    if wanted.intersection(required):
        issues.append("标准中同一货号同时列为参加和排除，请核实标准文件。")
        return "标准的参加和排除货号冲突。"

    if status == "UNKNOWN":
        check = "标准排除范围未确认。"
    elif status == "NONE":
        check = "标准无排除，已选货号的排除检查不适用。"
    elif all_goods:
        check = "全部商品不适用已选货号的排除检查。"
    elif selected is None:
        check = "已选商品未读全，无法核对标准排除货号。"
    else:
        hits = sorted(wanted & selected)
        result["excluded_selected"] = hits
        check = f"已选商品中有 {len(hits)} 个货号应排除。" if hits else "已选商品未命中标准排除货号。"

    if excluded_codes is None:
        issues.append("商家排除清单未单独核验。")
        return check + "商家排除清单未知。"
    observed, valid = _codes({"codes": excluded_codes}, "商家排除清单", issues)
    if not valid:
        return check + "商家排除清单待核实。"
    conflict = observed.intersection(selected or ())
    if conflict:
        differences.append({"field": "同时参加和排除", "expected": "无冲突", "actual": "、".join(sorted(conflict))})
        issues.append("商家参加和排除清单存在冲突，请核实这些货号的实际参与情况。")
        check += f"商家清单中有 {len(conflict)} 个货号冲突。"
    if status == "UNKNOWN":
        # Even an unfinished exclusion list cannot override explicitly required products.
        blocked = observed.intersection(required)
        if blocked:
            differences.append({"field": "应参加但已排除的货号", "expected": "参加", "actual": "、".join(sorted(blocked))})
            return check + f"商家排除 {len(observed)} 个货号，其中 {len(blocked)} 个应参加。"
        return check + f"商家排除 {len(observed)} 个货号。"
    missing, extra = wanted - observed, observed - wanted
    if missing:
        differences.append({"field": "漏排货号", "expected": "、".join(sorted(missing)), "actual": "未排除"})
    if extra:
        differences.append({"field": "多排货号", "expected": "不排除", "actual": "、".join(sorted(extra))})
    if missing or extra:
        return check + f"商家少排除 {len(missing)} 个，多排除 {len(extra)} 个。"
    if conflict:
        return check
    return check + f"商家排除清单与标准一致，共 {len(observed)} 个货号。"


def _matches_selection(evidence, selected):
    if "matched" not in evidence:
        return True  # Counts alone cannot identify individual outliers.
    matched = evidence["matched"]
    if not isinstance(matched, dict) or set(matched) != {"rapido", "beanpole", "sport"}:
        return False
    seen = set()
    for key, codes in matched.items():
        if not isinstance(codes, list) or len(codes) > evidence[key]:
            return False
        for code in codes:
            if not isinstance(code, str) or code not in selected or code in seen:
                return False
            seen.add(code)
    return evidence["verified"] == (seen == selected)


def _brands(coverage, evidence, all_goods, selected, result):
    issues = result["issues"]
    expected = {"RAPIDO": "RAPIDO", "RAPIDO_BEANPOLE": "RAPIDO 和 BEANPOLE"}.get(coverage)
    if not expected:
        issues.append("本场应参加的品牌范围尚未独立确认。")
    scope = f"应参加品牌为 {expected}。" if expected else "应参加品牌未确认。"
    if all_goods:
        issues.append("全部商品的实际品牌范围待核实。")
        return scope + "全部商品不适用已选商品的品牌筛查。"
    keys = ("rapido", "beanpole", "sport", "unknown")
    if (selected is None or not isinstance(evidence, dict) or type(evidence.get("verified")) is not bool
            or not all(type(evidence.get(key)) is int and evidence[key] >= 0 for key in keys)
            or sum(evidence[key] for key in keys) != len(selected) or not _matches_selection(evidence, selected)):
        issues.append("已选商品的品牌筛选结果缺失或与商品清单不符，请重新核实。")
        return scope + "已选商品的品牌待核实。"

    rapido, beanpole, sport, unknown = (evidence[key] for key in keys)
    summary = f"RAPIDO {rapido} 个，BEANPOLE {beanpole} 个，BEANPOLE SPORT {sport} 个，品牌未知 {unknown} 个"
    matched = evidence.get("matched", {})
    if not evidence["verified"]:
        pending = len(selected) - sum(map(len, matched.values()))
        issues.append(f"有 {pending} 个已选商品的品牌待核实。")
        summary = "筛选汇总为 " + summary + f"。其中 {pending} 个货号的品牌待核实"
    elif unknown:
        issues.append(f"有 {unknown} 个已选商品的品牌待核实。")
    groups = [("sport", "BEANPOLE SPORT")]
    if coverage == "RAPIDO":
        groups.append(("beanpole", "BEANPOLE"))
    outside = sum(evidence[key] if evidence["verified"] else len(matched.get(key, [])) for key, _ in groups)
    if expected and outside:
        detail = [name + " " + "、".join(sorted(matched[key])) for key, name in groups if matched.get(key)]
        actual = summary + ("。已核实超出范围的货号为 " + "，".join(detail) if detail else "")
        result["differences"].append({"field": "参加品牌", "expected": expected, "actual": actual})
        return scope + summary + f"。已核实 {outside} 个超出范围。"
    return scope + summary + "。"


def compare_live_selection(content, actual, captured_at, *, coverage, brand_evidence, excluded_codes=None):
    """Compare an independently confirmed version with a fresh, activity-bound read."""
    result = _compare_settings(content, actual, captured_at)
    all_goods = actual.get("scope") == "ALL"
    selected, valid = _codes(actual, "读回配置", [])
    if actual.get("scope") != "SELECTED" or not valid:
        selected = None
    result["exclusion_check"] = _exclusions(content, all_goods, selected, excluded_codes, result)
    result["brand_check"] = _brands(coverage, brand_evidence, all_goods, selected, result)
    return result
