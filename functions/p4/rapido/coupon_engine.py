"""冻结优惠券范围，核实商家身份并分析规则与北京时间有效期。"""

from bisect import bisect_left, bisect_right
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import math
import re

from ..core_files import canonical
from .domain import EXPECTED_ORIGIN, EXPECTED_SHOP, MERCHANT_SUBJECT

_COMMON = {
    "描述是否显示在推广领券页面": "否", "是否开启自叠加": "否", "是否与其它券叠加": "否",
    "是否特定券": "否", "是否参加常规促销": "是", "是否计算运费": "否", "是否计算分销提成": "是",
    "积分叠加使用": "否", "储值卡叠加使用": "否", "允许转赠": "否", "优惠券分享按钮": "否", "详情页显示领劵入口": "否",
}
_DEFAULT_HIDE = "前端隐藏优惠券面额区域"
DEFAULT_COUPON_RULES = {
    "通用": {**_COMMON, _DEFAULT_HIDE: "是"}, "满减券": {"是否还原商品原价": "否"}, "折扣优惠券": {"是否折上折": "是"},
}
FIXED_COUPON_RULES = {kind: {**_COMMON, **DEFAULT_COUPON_RULES[kind]} for kind in ("满减券", "折扣优惠券")}
_RULE_FIELDS = set().union(*(group.keys() for group in DEFAULT_COUPON_RULES.values()))
_BEIJING = timezone(timedelta(hours=8))
_PAGE = EXPECTED_ORIGIN + "/inno/bonus.php"
_DETAIL = _PAGE + "?act=edit&type_id="


def validate_ids(ids):
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 500
            or any(not isinstance(v, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", v) for v in ids)
            or len(set(ids)) != len(ids)):
        raise ValueError("请提供 1 至 500 个不同的优惠券 ID，仅可包含字母、数字、下划线和短横线。")
    return ids


def reference_rules(overrides=None):
    if overrides is None:
        overrides = {}
    if not isinstance(overrides, dict) or overrides.keys() - DEFAULT_COUPON_RULES.keys():
        raise ValueError("请按通用、满减券、折扣优惠券填写参考规则。")
    for group in overrides.values():
        if (not isinstance(group, dict) or group.keys() - _RULE_FIELDS
                or any(v not in ("是", "否", "") for v in group.values())):
            raise ValueError("请检查参考规则字段，并填写是、否或留空。")
    return deepcopy({**DEFAULT_COUPON_RULES, **overrides})


def inspect_coupon_rules(record, rules=None):
    fields = record["fields"]
    labels = {item["label"] for item in record.get("pageSchema", [])}
    if "订单满" in labels and _DEFAULT_HIDE in fields:
        labels.add(_DEFAULT_HIDE)
    kind = fields.get("优惠券类型", "")
    fixed = FIXED_COUPON_RULES.get(kind, {})
    rules = DEFAULT_COUPON_RULES if rules is None else rules
    effective = {**rules.get("通用", {}), **rules.get(kind, {}), **fixed}
    checks = []
    for field, expected in effective.items():
        if expected not in ("是", "否") or field not in fixed and field not in labels:
            continue
        actual = fields.get(field) or ""
        checks.append({"field": field, "expected": expected, "actual": actual, "fixed": field in fixed,
                       "status": "unknown" if actual == "" else "match" if actual == expected else "different"})
    return checks


def _parse_time(value):
    parts = re.fullmatch(
        r"([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2})[ T]([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?", value)
    if not parts or int(parts[1]) < 1900:
        return None
    try:
        return int(datetime(*map(int, parts.groups("0")), tzinfo=_BEIJING).timestamp() * 1000)
    except (ValueError, OSError, OverflowError):
        return None


def _clean(value):
    return "" if value is None else str(value).strip()


def _window(record, now):
    fields = record.get("fields", {})
    state = _clean(fields.get("发布状态") or fields.get("优惠券状态") or fields.get("状态") or record.get("publicationStatus"))
    publication = {"text": state or "发布状态未读到", "unpublished": state in ("未发布", "待发布", "草稿", "未上架")}
    left, right = (_clean(fields.get("有效期—" + key + "时间")) for key in ("开始", "结束"))
    base = {"record": record, "publication": publication, "startText": left, "endText": right}
    relative = re.search("领券|领取|相对", _clean(fields.get("有效期类型")))
    duration = next(((k[4:-1], _clean(v)) for k, v in fields.items()
                     if re.fullmatch("有效期（.+）", k) and _clean(v)), None)
    if relative or duration:
        if duration and left and right and not relative:
            reason = "同时读到固定日期和相对有效时长，请确认有效期类型。"
        else:
            try:
                length = float(duration[1]) if duration else 0
            except ValueError:
                length = 0
            if math.isfinite(length) and length > 0:
                return {**base, "relative": True, "stage": "领券后有效",
                        "reason": f"领取后 {duration[1]} {duration[0]}有效，不参与固定日期重叠比较。"}
            reason = "未读到可确认的领取后有效时长，请核查后台。"
    elif not left or not right:
        reason = "未读到完整的有效期起止时间，请核查后台。"
    else:
        start, end = _parse_time(left), _parse_time(right)
        if start is None or end is None:
            reason = "有效期日期无效或缺少时分，请核实。"
        elif start >= end:
            reason = "有效期开始时间必须早于结束时间。"
        else:
            return {**base, "start": start, "end": end,
                    "stage": "尚未开始" if now < start else "已结束" if now > end else "有效期内"}
    return {**base, "stage": "待确认", "reason": reason}


def _milliseconds(now):
    if now is None:
        now = datetime.now(timezone.utc)
    if isinstance(now, datetime):
        if now.tzinfo is None:
            now = now.replace(tzinfo=_BEIJING)
        return int(now.timestamp() * 1000)
    return now


def analyze_coupon_times(records, now=None):
    now = _milliseconds(now)
    windows = [_window(record, now) for record in records]
    valid = sorted((w for w in windows if "start" in w), key=lambda w: (w["start"], w["end"]))
    relative = [w for w in windows if w.get("relative")]
    pending = [w for w in windows if w["stage"] == "待确认"]
    starts = [w["start"] for w in valid]
    ends = sorted(w["end"] for w in valid)
    for w in valid:
        a, b = w["start"], w["end"]
        w["overlapCount"] = bisect_left(starts, b) - bisect_right(ends, a) - 1
        w["boundaryCount"] = (bisect_right(starts, b) - bisect_left(starts, b)
                              + bisect_right(ends, a) - bisect_left(ends, a))
    return {
        "windows": windows, "valid": valid, "relative": relative, "pending": pending,
        "fixedCount": len(valid), "relativeCount": len(relative), "pendingCount": len(pending),
        "overlapCount": sum(w["overlapCount"] for w in valid) // 2,
        "boundaryCount": sum(w["boundaryCount"] for w in valid) // 2,
        "upcomingCount": sum(w["stage"] == "尚未开始" for w in windows),
        "unpublishedCount": sum(w["publication"]["unpublished"] for w in windows),
    }


def time_review_snapshot(records, now=None):
    now = _milliseconds(now)
    analysis = analyze_coupon_times(records, now)
    windows = []
    for w in analysis["windows"]:
        record = w["record"]
        windows.append({"number": record.get("number", ""), "url": record.get("url", ""),
                        "name": record["fields"].get("优惠券名称", ""), "publication": w["publication"]["text"],
                        "stage": w["stage"], "start": w["startText"], "end": w["endText"],
                        **{k: w[k] for k in ("reason", "overlapCount", "boundaryCount") if k in w}})
    return {"timezone": "Asia/Shanghai", "computedAt": datetime.fromtimestamp(now/1000, timezone.utc).isoformat(),
            "windows": windows, **{k: v for k, v in analysis.items() if k.endswith("Count")}}


def _check_capture(task, packet):
    expected_ids = set(validate_ids(task["coupon_ids"]))
    if (not isinstance(packet, dict) or packet.get("task_id") != task["task_id"]
            or set(packet) != {"task_id", "operation", "collection_complete", "standard_sha256", "records", "platform_identity"}
            or packet.get("operation") != "coupon" or packet.get("collection_complete") is not True
            or packet.get("standard_sha256") != task["standard_sha256"]):
        raise ValueError("采集包与当前任务不符或未采集完整，请继续原任务。")
    identity = packet.get("platform_identity")
    urls = {_DETAIL + cid: cid for cid in expected_ids}
    identity_keys = {"version", "context_kind", "subject", "subject_selector", "subject_count", "expected_shop",
                     "coupon_shop_scope", "coupon_brand_scope", "source_url", "coupon_ids"}
    if (not isinstance(identity, dict) or type(identity.get("version")) is not int or identity["version"] != 1
            or set(identity) != identity_keys
            or identity.get("context_kind") != "MERCHANT_GLOBAL" or identity.get("subject") != MERCHANT_SUBJECT
            or identity.get("subject_selector") != ".login_brand" or type(identity.get("subject_count")) is not int
            or identity["subject_count"] != 1 or identity.get("expected_shop") != EXPECTED_SHOP
            or identity.get("coupon_shop_scope") != "UNKNOWN" or identity.get("coupon_brand_scope") != "UNKNOWN"
            or not isinstance(identity.get("source_url"), str)
            or identity["source_url"] not in (*urls, _PAGE, _PAGE + "?act=list")
            or set(validate_ids(identity.get("coupon_ids"))) != expected_ids):
        raise ValueError("请核对商家登录主体、店铺和本单优惠券范围，重新采集。")
    records = packet.get("records")
    if not isinstance(records, list) or len(records) != len(expected_ids):
        raise ValueError("采集数量与本单不一致，请采集完整的优惠券清单。")
    verified = {}
    for record in records:
        if (not isinstance(record, dict) or not isinstance(record.get("url"), str) or record["url"] not in urls
                or not isinstance(record.get("fields"), dict) or not record["fields"]
                or not isinstance(record["fields"].get("优惠券类型", ""), str)
                or not isinstance(record.get("pageSchema"), list)
                or not all(isinstance(v, dict) and isinstance(v.get("label"), str) for v in record["pageSchema"])):
            raise ValueError("优惠券详情缺失、重复或来源不符，请核实后继续原任务。")
        cid = urls.pop(record["url"])
        verified[cid] = record
    return verified


def evaluate_coupon_capture(task, packet, *, now=None):
    verified = _check_capture(task, packet)
    rules = task["reference_rules"]
    result = []
    for cid in task["coupon_ids"]:
        record = verified[cid]
        checks = inspect_coupon_rules(record, rules)
        data = [record["fields"], record["pageSchema"]]
        if record.get("publicationStatus"):
            data.append(record["publicationStatus"])
        rule_values = sorted([c["field"], c["expected"]] for c in checks)
        result.append({"key": cid, "record": record, "checks": checks, "status": "pending",
                       "data": canonical(data).decode(), "rules": canonical(rule_values).decode()})
    return {"records": result, "timeReview": time_review_snapshot([r["record"] for r in result], now), "rules": rules}
