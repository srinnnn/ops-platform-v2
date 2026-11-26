"""Strict, lossless file contract for Chrome collection (no business computation)."""

from __future__ import annotations

import json
import os
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import yaml

from ...core.models import PageData, PageSnapshot

SHOP = "碧柔官方旗舰店"
DECIMALS = {"member_gmv", "member_aov", "old_coupon_gmv", "new_coupon_gmv"}


def deferred_policy() -> dict[str, Any]:
    default = Path(__file__).resolve().parents[4] / "config"
    root = Path(os.environ.get("BIORE_CONFIG_ROOT", str(default)))
    return dict(yaml.safe_load((root / "deferred_page_metrics.yaml").read_text("utf-8")))


def _unique_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"JSON存在重复字段：{key}")
        result[key] = value
    return result


class PageMetricError(ValueError):
    """All missing/invalid metrics, with enough context for repair without raw payloads."""

    def __init__(self, errors: list[dict[str, Any]], report_date: str = "") -> None:
        self.errors = errors
        names = "、".join(f"{e['source']} {e['label']}" for e in errors)
        super().__init__(f"{report_date} 页面数据待核实：{names}。"
                         "已保留来源，可补录或重采异常页面。")


def metric_number(field: str, value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("必须填写十进制数值")
    try:
        number = Decimal(value)
    except InvalidOperation:
        raise ValueError("数值格式无效") from None
    if not number.is_finite() or number < 0:
        raise ValueError("必须为非负有限数值")
    if field not in DECIMALS and number != number.to_integral_value():
        raise ValueError("人数或数量必须为整数")
    return str(number)


def inspect_response_metrics(
    source: dict[str, Any], spec: dict[str, Any]
) -> tuple[dict[str, str], list[dict[str, Any]]]:
    """Select configured fields without decoding JSON numbers through binary floats."""
    responses = {
        item["id"]: json.loads(
            item["body"],
            parse_int=str,
            parse_float=str,
            object_pairs_hook=_unique_pairs,
        )
        for item in source["responses"]
    }
    mappings = spec.get("metrics", {})
    if not mappings:
        raise ValueError("目标接口字段映射尚未验证")
    result = {}
    errors = []
    for field, mapping in mappings.items():
        kind, reason = "invalid", ""
        try:
            value = responses[mapping["response"]]
            for key in mapping["path"]:
                if value is None:
                    break
                value = value[key]
            if value is None or (isinstance(value, str) and value.strip() in {"", "-", "—", "--"}):
                kind, reason = "missing", "接口未提供数值"
            else:
                result[field] = metric_number(field, value)
        except KeyError:
            kind, reason = "missing", "接口缺少字段"
        except (ValueError, TypeError, IndexError) as exc:
            reason = str(exc) if isinstance(exc, ValueError) else "接口字段结构或类型无效"
        if reason:
            errors.append({"source": source["code"], "field": field,
                           "label": mapping.get("label", field), "kind": kind,
                           "reason": reason, "path": mapping["path"],
                           "response": mapping["response"]})
    return result, errors


def response_metrics(source: dict[str, Any], spec: dict[str, Any]) -> dict[str, str]:
    result, errors = inspect_response_metrics(source, spec)
    if errors:
        raise PageMetricError(errors, source.get("report_date", ""))
    return result


def read_page_json(path: Path, report_date: date) -> PageData:
    raw = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_pairs)
    if (
        raw.get("contract_version") != "1"
        or raw.get("shop_name") != SHOP
        or raw.get("report_date") != report_date.isoformat()
        or not raw.get("shop_id")
    ):
        raise ValueError("页面JSON契约、店铺身份或报告日期不匹配")
    metrics = raw.get("metrics", {})
    missing = {"pc_shop_favorite_buyers", "wireless_shop_favorite_buyers"} - metrics.keys()
    if missing:
        raise ValueError(
            "页面JSON缺少分设备店铺收藏买家数，请从原始证据重新标准化："
            + ", ".join(sorted(missing))
        )
    pending = raw.get("pending_metrics", [])
    pending_fields = {p["field"] for p in pending}
    if len(pending_fields) != len(pending) or pending_fields - deferred_policy()["fields"].keys():
        raise ValueError("待补录指标重复或未授权留空")
    null_fields = {key for key, value in metrics.items() if value is None}
    if null_fields != pending_fields:
        raise ValueError("空白指标与待补录记录不一致")
    allowed = set(PageData.model_fields) - {"report_date", "snapshots", "pending_metrics"}
    if set(metrics) - allowed:
        raise ValueError("页面JSON包含未知指标")
    values: dict[str, Any] = {}
    for key, value in metrics.items():
        if value is None and key in pending_fields:
            values[key] = None
            continue
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{key} 必须使用十进制字符串，不能缺失或使用浮点JSON")
        number = Decimal(value)
        if not number.is_finite() or (number < 0 and key != "net_fans"):
            raise ValueError(f"{key} 数值不合法")
        if key not in DECIMALS and number != number.to_integral_value():
            raise ValueError(f"{key} 必须为整数")
        values[key] = number if key in DECIMALS else int(number)
    snapshots = [PageSnapshot.model_validate(item) for item in raw.get("snapshots", [])]
    if {item.page_code for item in snapshots} != {"P1", "P2", "P3"}:
        raise ValueError("页面JSON必须包含P1、P2、P3证据")
    for snapshot in snapshots:
        url = urlsplit(snapshot.url)
        if (
            snapshot.report_date != report_date
            or snapshot.collected_at.tzinfo is None
            or url.scheme != "https"
            or url.hostname != "sycm.taobao.com"
            or url.username
            or url.password
        ):
            raise ValueError("页面证据日期、时区或来源不合法")
    return PageData(report_date=report_date, snapshots=snapshots, pending_metrics=pending, **values)
