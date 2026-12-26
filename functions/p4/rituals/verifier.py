"""Reconcile independent reads before constructing the server's SKU catalogues."""

import time

from .domain import (
    Channel, MiniChannelCapture, MiniPage, SearchPage, StandardRow, WechatChannelCapture,
    valid_capture_time, validate_channel_shops, yuan_to_minor,
)


def _require(condition, code):
    if not condition:
        raise ValueError(code)


def _flatten(pages, size):
    error = "CAPTURE_PAGINATION_INVALID"
    _require(pages, error)
    total = pages[0].total
    count = max(1, (total + size - 1) // size)
    _require(len(pages) == count, error)
    rows = []
    for number, page in enumerate(pages, 1):
        _require(page.page == number and page.total == total, error)
        if isinstance(page, MiniPage):
            _require(page.pages == count or (total == 0 and page.pages == 0), error)
        items = page.ids if isinstance(page, SearchPage) else page.rows
        _require(len(items) == min(size, total - len(rows)), error)
        rows.extend(items)
    return rows


def _unique_ids(values):
    ids = [str(value) for value in values]
    _require(len(ids) == len(set(ids)), "DUPLICATE_CAPTURE_ID")
    return ids


def _mini_items(cap: MiniChannelCapture, codes):
    _require(cap.before == cap.after, "CATALOGUE_CHANGED")
    if "queries_after" in cap.model_fields_set:
        _require(cap.queries == cap.queries_after, "PRICE_QUERIES_CHANGED")
    _require(len(cap.queries) == len(codes) and {q.code for q in cap.queries} == set(codes),
             "PRICE_QUERY_SCOPE_MISMATCH")
    products = {}
    for product in _flatten(cap.before, 100):
        pid = str(product.id)
        _require(pid not in products, "DUPLICATE_CAPTURE_ID")
        products[pid] = product, set(_unique_ids(product.sku_ids))

    items, seen = [], set()
    for query in cap.queries:
        for row in _flatten(query.pages, 100):
            # Weisas searches by substring. A sibling may reappear in its own query.
            if row.sku_code.strip() != query.code:
                continue
            pid, sid = str(row.item_id), str(row.sku_id)
            _require((pid, sid) not in seen, "DUPLICATE_SKU_EVIDENCE")
            seen.add((pid, sid))
            product, sku_ids = products.get(pid, (None, set()))
            if product:
                _require(sid in sku_ids and (not row.item_code or row.item_code == product.code),
                         "PRODUCT_SKU_MISMATCH")
            price = None
            if row.store_sale_price not in (None, ""):
                price = yuan_to_minor(row.store_sale_price)
            items.append({
                "product_id": pid, "sku_id": sid, "sku_code": query.code,
                "product_title": row.name or (product.name if product else ""),
                "price_minor": price,
                "live": product is not None and product.status == 3 and row.sku_status == 1,
                "verified": bool(row.item_code.strip() and price is not None
                                 and row.sku_status is not None and (not product or product.status is not None)),
            })
    return len(products), items


def _wechat_items(cap: WechatChannelCapture, codes):
    groups = [codes[start:start + 2] for start in range(0, len(codes), 2)]
    _require([batch.codes for batch in cap.search_batches] == groups, "SEARCH_SCOPE_MISMATCH")
    hits = {}
    for batch in cap.search_batches:
        _require(batch.before == batch.after, "SEARCH_RESULTS_CHANGED")
        for pid in _unique_ids(_flatten(batch.before, 20)):
            # The first group to find a product determines its position in both full reads.
            hits.setdefault(pid, set()).update(batch.codes)
    _require(cap.before == cap.after, "CATALOGUE_CHANGED")
    products = _flatten(cap.before, 20)
    _require([str(row.id) for row in products] == list(hits)
             and [str(detail.requested_id) for detail in cap.details] == list(hits), "PRODUCT_SCOPE_MISMATCH")

    items = []
    required = set(codes)
    for product, detail in zip(products, cap.details, strict=True):
        pid = str(product.id)
        sku_ids = set(_unique_ids(product.sku_ids))
        quote_ids = _unique_ids(quote.sku_id for quote in product.quotes)
        detail_ids = _unique_ids(row.sku_id for row in detail.rows)
        _require(sku_ids and sku_ids == set(quote_ids) == set(detail_ids), "PRODUCT_SKU_MISMATCH")
        quotes = dict(zip(quote_ids, product.quotes, strict=True))
        for row in detail.rows:
            sid = str(row.sku_id)
            quote = quotes[sid]
            _require(str(row.product_id) == pid and row.snapshot == quote.snapshot, "PRODUCT_SKU_MISMATCH")
            code = row.sku_code.strip()
            _require(code not in required or code in hits[pid], "SEARCH_SCOPE_MISMATCH")
            _require(row.detail_price == quote.list_price, "SKU_PRICE_CHANGED")
            items.append({
                "product_id": pid, "sku_id": sid, "sku_code": code, "product_title": product.name,
                "price_minor": row.detail_price, "live": product.status == 5 and row.status == 5,
                "verified": bool(code and row.detail_price is not None and row.status is not None
                                 and product.status is not None),
            })
    return len(products), items


def validate_and_normalize_captures(
    rows: list[StandardRow], captures: list[MiniChannelCapture | WechatChannelCapture],
    *, channel_shops: dict[str, str], now: float | None = None,
) -> list[dict]:
    shops = validate_channel_shops(channel_shops)
    now = time.time() if now is None else now
    required = {channel for row in rows for channel in row.channels}
    _require(required and len(captures) == len(required) and {c.channel for c in captures} == required,
             "CAPTURE_CHANNEL_SCOPE_MISMATCH")
    catalogues = []
    for cap in captures:
        codes = [row.code for row in rows if cap.channel in row.channels]
        _require(cap.requested_codes == codes, "CAPTURE_CODE_SCOPE_MISMATCH")
        _require(valid_capture_time(cap.captured_at, now), "INVALID_CAPTURE_TIME")
        _require(cap.shop_before == cap.shop_after, "SHOP_CHANGED")
        shop = cap.shop_before if cap.channel == Channel.MINI else cap.shop_before[0]
        _require(str(shop.id) == shops[cap.channel] and shop.name.strip(), "SHOP_IDENTITY_MISMATCH")
        count, items = (_mini_items(cap, codes) if isinstance(cap, MiniChannelCapture)
                        else _wechat_items(cap, codes))
        catalogues.append({
            "channel": cap.channel, "shop_id": str(shop.id), "shop_name": shop.name,
            "captured_at": cap.captured_at, "requested_codes": codes, "product_count": count,
            "complete": True, "items": items,
        })
    return catalogues
