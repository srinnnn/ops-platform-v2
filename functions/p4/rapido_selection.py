"""P4 comparison of validated, selected items. Explicit exclusions are a separate fact."""

from datetime import datetime

from .rapido_promotion import compare_promotion


def compare_selection(content, actual, captured_at):
    result = compare_promotion(content["standard"], actual, complete=True)
    # The detail and the complete selected query establish membership, not a separate excluded list.
    # A stopped activity after expiry does not establish its state during the promotion.
    if not actual["enabled"] and datetime.fromisoformat(captured_at.replace("Z", "+00:00")) > datetime.fromisoformat(actual["ends_at"]):
        result["differences"] = [d for d in result["differences"] if d["field"] != "活动启用"]
        result["issues"].append("采集时活动已结束且关闭，档期内启用状态待核实。")
    result["excluded_selected"] = sorted(set(content["excluded_codes"]).intersection(actual["codes"] or ()))
    if content["exclusion"] == "UNKNOWN":
        result["issues"].append("标准文件尚未确认排除范围。")
    if actual["scope"] != content["standard"]["scope"]:
        result["issues"].append("商品范围不同，无法逐个判断应参加而未参加的货号。")
    result["issues"].append("商家排除清单未单独核验。")
    # A partial comparison has no whole-promotion verdict.
    return {key: result[key] for key in ("differences", "missing_codes", "extra_codes", "excluded_selected", "issues")}
