"""Presentation policy. Never turn technical uncertainty into manual numeric entry."""

from __future__ import annotations

import hashlib
import re
from decimal import Decimal
from difflib import SequenceMatcher
from typing import Any


def product_hints(entries: list[dict[str, Any]], title: str) -> list[dict[str, str]]:
    def words(value: str) -> str:
        value = re.sub(r"【[^】]*】|\[[^]]*\]", "", value.lower())
        return re.sub(r"biore|碧柔|\s|清爽水润|双11狂欢购", "", value)

    products = {e["barcode"]: e for e in entries if e.get("name") and not e.get("duplicate")}
    source = words(title)
    ranked = sorted(
        products.values(),
        key=lambda e: SequenceMatcher(None, source, words(e["name"])).ratio(),
        reverse=True,
    )
    return [
        {
            "name": e["name"],
            "barcode": e["barcode"],
            "basis": "已有商品资料，名称或规格相似；仅作候选，不会自动应用",
        }
        for e in ranked[:3]
        if SequenceMatcher(None, source, words(e["name"])).ratio() >= 0.5
    ]


def grouped_issues(groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for group in groups:
        for issue in group.get("issues", []):
            pending = issue.get("pending") or {}
            if not pending:
                continue
            kind = pending.get("kind", "technical")
            key = str(pending.get("key", ""))
            identity = f"{kind}:{key}"
            entry = result.setdefault(
                identity,
                {
                    "id": hashlib.sha256(identity.encode()).hexdigest()[:24],
                    "kind": kind,
                    "key": key,
                    "dates": [],
                    "amount": "0",
                    "quantity": "0",
                    "evidence": [],
                    "owner": "business" if kind == "unmapped_sku" else "maintenance",
                    "impact": pending.get("affected_outputs", "相关指标待核验"),
                    "title": pending.get("title", ""),
                    "status": "needs_confirmation",
                },
            )
            day = group.get("date", "")
            evidence_key = (
                day,
                issue.get("code"),
                tuple(
                    (s.get("file"), s.get("sheet"), s.get("row"))
                    for s in pending.get("sources", [])
                ),
            )
            marker = repr(evidence_key)
            if marker in entry.setdefault("_seen", []):
                continue
            entry["_seen"].append(marker)
            entry["dates"] = sorted(set([*entry["dates"], day]))
            for field in ("amount", "quantity"):
                entry[field] = str(Decimal(entry[field]) + Decimal(str(pending.get(field, 0))))
            entry["evidence"].extend(pending.get("sources", []))
    for entry in result.values():
        entry.pop("_seen", None)
        if entry["kind"] == "unmapped_sku":
            entry["summary"] = (
                f"销售编码 {entry['key'] or '缺失'} 待确认，涉及 {entry['amount']} 元。"
            )
            entry["next_action"] = {"label": "确认商品", "action": "catalog"}
        else:
            entry["summary"] = "部分来源仍需核验，已保留原始数据和更新进度。"
            entry["next_action"] = {"label": "查看进度", "action": "maintenance"}
    return list(result.values())


def failure_notice(message: str | None) -> dict[str, Any]:
    text = message or ""
    if any(word in text for word in ("登录", "验证码", "授权已过期")):
        return {
            "summary": "商家后台需要重新登录，已保留更新进度。",
            "owner": "business",
            "next_action": {"label": "登录后继续", "action": "login"},
        }
    if "新月" in text or "当月日报" in text:
        return {
            "summary": "需要新月业务模板，上传后将接着已有数据继续。",
            "owner": "business",
            "next_action": {"label": "上传模板", "action": "month_template"},
        }
    return {
        "summary": "日报暂未生成，进度已保存，已进入维护待处理。无需重新提交数据。",
        "owner": "maintenance",
        "next_action": {"label": "查看进度", "action": "maintenance"},
    }


def transient_failure(message: str | None) -> bool:
    text = (message or "").lower()
    protected = ("hash", "哈希", "店铺", "日期", "映射", "sku", "规则", "身份", "登录", "授权")
    return not any(w in text for w in protected) and any(
        w in text
        for w in (
            "timeout",
            "timed out",
            "超时",
            "temporarily",
            "connection reset",
            "503",
            "502",
            "响应较慢",
            "访问被拒绝",
            "permission denied",
        )
    )
