"""Validate the paired collector's sanitized read-query trace, not a server signature."""
from datetime import datetime, timedelta, timezone
import re

from .store import canonical, digest

ENDPOINT = "https://shell.mkt.taobao.com/coupon/getActivities"
BASIS = "merchant_read_query_itemIds"


def validate_seller_session(receipt, item_id, captured_at, evaluated_at=None):
    """A collector trace of the seller permission check, never a server signature."""
    if not isinstance(receipt,dict) or receipt.get("success") is not True:
        raise ValueError("缺少同一卖家会话的只读权限证明")
    expected={"endpoint":ENDPOINT,"method":"POST","body":{"tagList":None,"itemIds":[item_id],"curPage":1,"pageSize":10}}
    if receipt.get("query")!=expected:raise ValueError("卖家会话证明与当前商品不一致")
    try:
        received=datetime.fromisoformat(receipt["received_at"])
        captured=datetime.fromisoformat(captured_at)
        current=evaluated_at or datetime.now(timezone.utc)
        if received.tzinfo is None or received>captured or current-received>timedelta(minutes=15):
            raise ValueError("卖家会话证明已过期或时间无效")
    except (TypeError,KeyError):raise ValueError("卖家会话证明缺少有效时间") from None


def validate_query_receipts(data, captured_at, evaluated_at=None):
    if data.get("scope_basis") != BASIS:
        raise ValueError("缺少当前商品的只读查询回执")
    coupons, total, receipts = data.get("coupons"), data.get("total"), data.get("query_receipts")
    if not isinstance(data.get("item_id"),str) or not re.fullmatch(r"\d{5,30}",data["item_id"]):
        raise ValueError("只读查询商品ID无效")
    if not isinstance(coupons, list) or type(total) is not int or not 0 <= total <= 1000 or len(coupons) != total or any(not isinstance(c,dict) or not c.get("coupon_id") for c in coupons):
        raise ValueError("只读查询累计行数或总数无效")
    pages = list(range(1, max(1, (total + 9) // 10) + 1))
    if not isinstance(receipts, list) or len(receipts) != len(pages) or data.get("pages") != pages or any(not isinstance(r,dict) for r in receipts):
        raise ValueError("只读查询页序或回执数量不完整")
    captured = datetime.fromisoformat(captured_at)
    current = evaluated_at or datetime.now(timezone.utc)
    previous = None
    for page, receipt in zip(pages, receipts):
        query = receipt.get("query", {})
        expected = {"tagList": None, "itemIds": [data.get("item_id")], "curPage": page, "pageSize": 10}
        if not isinstance(query,dict) or set(query)!={"endpoint","method","body"} or query.get("endpoint") != ENDPOINT or query.get("method") != "POST" or query.get("body") != expected:
            raise ValueError("只读查询回执的商品、页码或筛选条件不一致")
        if receipt.get("page") != page or type(receipt.get("total")) is not int or receipt["total"] != total:
            raise ValueError("只读查询回执的页号或总数不一致")
        if receipt.get("total_pages") not in ([0, 1] if total == 0 else [(total + 9) // 10]):
            raise ValueError("只读查询回执的总页数不一致")
        subset = coupons[(page - 1) * 10:page * 10]
        if receipt.get("coupon_ids") != [c.get("coupon_id") for c in subset] or receipt.get("normalized_fields_sha256") != digest(canonical(subset).encode()):
            raise ValueError("券字段与对应查询回执不一致")
        try:received = datetime.fromisoformat(receipt.get("received_at"))
        except (TypeError,ValueError):raise ValueError("只读查询回执缺少有效时间") from None
        if received.tzinfo is None or captured.tzinfo is None or received > current + timedelta(seconds=30) or current - received > timedelta(minutes=15):
            raise ValueError("只读查询回执时间无效或过期")
        if (previous is None and received != captured) or (previous is not None and received < previous):
            raise ValueError("只读查询回执时间与采集时间或页序不一致")
        previous = received
