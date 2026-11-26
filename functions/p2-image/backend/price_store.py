"""Persistent SKU price history shared by all image vector indexes."""

from __future__ import annotations

import csv
import re
import sqlite3
import uuid
from contextlib import closing
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path

from openpyxl import load_workbook


COLUMN_ALIASES = {
    "sku": ("SKU编码", "货号", "SKU", "sku", "商品编码"),
    "brand": ("品牌", "brand", "Brand"),
    "spu": ("SPU编码", "产品ID", "款号", "spu"),
    "name": ("商品名称", "标题", "商品名", "name"),
    "color": ("主色", "货号名称", "颜色", "color"),
    "list_price": ("吊牌价", "建议零售价", "零售价", "RRP", "list_price"),
    "actual_price": ("实际售价", "实际价格", "当前售价", "销售价", "活动价", "actual_price"),
}


def _text(value: object) -> str:
    return "" if value is None else str(value).strip()


def _brand(value: object) -> str:
    raw = _text(value)
    for separator in (":", "："):
        prefix, found, rest = raw.partition(separator)
        if found and prefix.strip().isdigit() and rest.strip():
            return rest.strip()
    return raw


def _cents(value: object, field: str, *, required: bool) -> int | None:
    raw = _text(value).replace(",", "").replace("¥", "").replace("￥", "").replace("元", "")
    if not raw:
        if required:
            raise ValueError(f"{field} 不能为空")
        return None
    try:
        amount = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError(f"{field} 不是有效金额：{value}") from exc
    if not amount.is_finite() or amount <= 0:
        raise ValueError(f"{field} 必须大于 0：{value}")
    rounded = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if rounded != amount:
        raise ValueError(f"{field} 最多保留两位小数：{value}")
    return int(rounded * 100)


def _read_rows(path: Path) -> tuple[list[str], list[dict[str, object]]]:
    if not path.is_file():
        raise ValueError(f"价格文件不存在：{path}")
    if path.suffix.lower() == ".xlsx":
        workbook = load_workbook(path, read_only=True, data_only=True)
        try:
            sheet = workbook["图片命名规则表"] if "图片命名规则表" in workbook else workbook.active
            values = sheet.iter_rows(values_only=True)
            headers = [_text(value) for value in next(values, ())]
            rows = [dict(zip(headers, cells)) for cells in values]
        finally:
            workbook.close()
    elif path.suffix.lower() == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            headers = list(reader.fieldnames or [])
            rows = list(reader)
    else:
        raise ValueError("价格文件只支持 CSV 或 XLSX")
    return headers, rows


def _columns(headers: list[str]) -> dict[str, str]:
    available = {_text(header).casefold(): header for header in headers}
    resolved = {}
    for field, aliases in COLUMN_ALIASES.items():
        for alias in aliases:
            if alias.casefold() in available:
                resolved[field] = available[alias.casefold()]
                break
    if "sku" not in resolved or "actual_price" not in resolved:
        raise ValueError("价格文件必须包含 SKU/货号 和 实际售价/实际价格 两列")
    return resolved


def _connect(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys=ON")
    connection.executescript("""
        CREATE TABLE IF NOT EXISTS products (
            brand TEXT NOT NULL,
            sku TEXT NOT NULL,
            spu TEXT NOT NULL DEFAULT '',
            name TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT '',
            list_price_cents INTEGER CHECK(list_price_cents > 0),
            PRIMARY KEY (brand, sku)
        );
        CREATE TABLE IF NOT EXISTS price_imports (
            batch_id TEXT PRIMARY KEY,
            source_name TEXT NOT NULL,
            activity_name TEXT NOT NULL DEFAULT '',
            imported_at TEXT NOT NULL,
            row_count INTEGER NOT NULL,
            changed_count INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS price_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            brand TEXT NOT NULL,
            sku TEXT NOT NULL,
            actual_price_cents INTEGER NOT NULL CHECK(actual_price_cents > 0),
            list_price_cents INTEGER CHECK(list_price_cents > 0),
            recorded_at TEXT NOT NULL,
            batch_id TEXT NOT NULL,
            FOREIGN KEY (brand, sku) REFERENCES products (brand, sku),
            FOREIGN KEY (batch_id) REFERENCES price_imports (batch_id)
        );
        CREATE INDEX IF NOT EXISTS price_events_sku ON price_events (brand, sku, id DESC);
        CREATE TABLE IF NOT EXISTS current_prices (
            brand TEXT NOT NULL,
            sku TEXT NOT NULL,
            event_id INTEGER NOT NULL,
            PRIMARY KEY (brand, sku),
            FOREIGN KEY (brand, sku) REFERENCES products (brand, sku),
            FOREIGN KEY (event_id) REFERENCES price_events (id)
        );
    """)
    return connection


def _known_brands(connection: sqlite3.Connection, sku: str) -> list[str]:
    return [row[0] for row in connection.execute(
        "SELECT brand FROM products WHERE sku=? ORDER BY brand", (sku,))]


def import_price_file(database: Path, source: Path, source_name: str | None = None,
                      activity_name: str = "", brand_context=None) -> dict[str, object]:
    """Import one authoritative snapshot; only changed SKU prices create events."""
    headers, raw_rows = _read_rows(source)
    columns = _columns(headers)
    prepared: dict[tuple[str, str], dict[str, object]] = {}
    with closing(_connect(database)) as connection:
        for line, raw in enumerate(raw_rows, start=2):
            sku = _text(raw.get(columns["sku"]))
            if not sku:
                continue
            if brand_context:
                from brand_registry import normalize_product
                normalize_product({'brand': _text(raw.get(columns.get('brand', '')))}, brand_context,
                                  _text(raw.get('品牌码')))
                brand = brand_context['code']
            else:
                brand = _brand(raw.get(columns["brand"])) if "brand" in columns else ""
            if not brand:
                matches = _known_brands(connection, sku)
                if len(matches) != 1:
                    raise ValueError(f"第 {line} 行 SKU {sku} 无法确定品牌；请提供品牌列或先导入完整商品表")
                brand = matches[0]
            item = {
                "brand": brand,
                "sku": sku,
                "spu": _text(raw.get(columns["spu"])) if "spu" in columns else "",
                "name": _text(raw.get(columns["name"])) if "name" in columns else "",
                "color": _text(raw.get(columns["color"])) if "color" in columns else "",
                "list_price_cents": _cents(raw.get(columns["list_price"]), "吊牌价", required=False)
                if "list_price" in columns else None,
                "actual_price_cents": _cents(raw.get(columns["actual_price"]), "实际售价", required=True),
            }
            key = (brand, sku)
            if key in prepared and prepared[key] != item:
                raise ValueError(f"同一文件中 SKU {sku} 的商品或价格信息冲突")
            prepared[key] = item
        if not prepared:
            raise ValueError("价格文件没有有效 SKU")

        timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
        batch_id = uuid.uuid4().hex
        activity_name = activity_name.strip()
        if len(activity_name) > 80:
            raise ValueError("活动名称不能超过 80 个字符")
        changed = 0
        with connection:
            connection.execute(
                "INSERT INTO price_imports VALUES (?, ?, ?, ?, ?, ?)",
                (batch_id, source_name or source.name, activity_name,
                 timestamp, len(prepared), 0),
            )
            for (brand, sku), item in prepared.items():
                old = connection.execute(
                    "SELECT p.name, p.list_price_cents FROM products p WHERE p.brand=? AND p.sku=?",
                    (brand, sku),
                ).fetchone()
                if old is None and not item["name"]:
                    raise ValueError(f"新 SKU {sku} 缺少商品名称；请先导入完整商品表")
                connection.execute("""
                    INSERT INTO products (brand, sku, spu, name, color, list_price_cents)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(brand, sku) DO UPDATE SET
                        spu=CASE WHEN excluded.spu!='' THEN excluded.spu ELSE products.spu END,
                        name=CASE WHEN excluded.name!='' THEN excluded.name ELSE products.name END,
                        color=CASE WHEN excluded.color!='' THEN excluded.color ELSE products.color END,
                        list_price_cents=COALESCE(excluded.list_price_cents, products.list_price_cents)
                """, (brand, sku, item["spu"], item["name"], item["color"], item["list_price_cents"]))
                current = connection.execute("""
                    SELECT e.actual_price_cents FROM current_prices c
                    JOIN price_events e ON e.id=c.event_id
                    WHERE c.brand=? AND c.sku=?
                """, (brand, sku)).fetchone()
                if current is not None and current[0] == item["actual_price_cents"]:
                    continue
                event_list_price = item["list_price_cents"] if item["list_price_cents"] is not None else (
                    old["list_price_cents"] if old is not None else None)
                cursor = connection.execute("""
                    INSERT INTO price_events (brand, sku, actual_price_cents, list_price_cents,
                                              recorded_at, batch_id)
                    VALUES (?, ?, ?, ?, ?, ?)
                """, (brand, sku, item["actual_price_cents"], event_list_price,
                       timestamp, batch_id))
                connection.execute("""
                    INSERT INTO current_prices (brand, sku, event_id) VALUES (?, ?, ?)
                    ON CONFLICT(brand, sku) DO UPDATE SET event_id=excluded.event_id
                """, (brand, sku, cursor.lastrowid))
                changed += 1
            connection.execute("UPDATE price_imports SET changed_count=? WHERE batch_id=?",
                               (changed, batch_id))
        return {"batch_id": batch_id, "source": source_name or source.name,
                "activity_name": activity_name, "imported_at": timestamp,
                "rows": len(prepared), "changed": changed, "unchanged": len(prepared) - changed}


def _record(row: sqlite3.Row) -> dict[str, object]:
    item = dict(row)
    for key in ("list_price_cents", "actual_price_cents"):
        if key in item:
            value = item.pop(key)
            item[key.removesuffix("_cents")] = None if value is None else f"{Decimal(value) / 100:.2f}"
    if item.get("list_price") is not None and item.get("actual_price") is not None:
        difference = Decimal(item["list_price"]) - Decimal(item["actual_price"])
        item["price_gap"] = f"{difference:.2f}"
        item["discount_rate"] = f"{Decimal(item['actual_price']) / Decimal(item['list_price']):.4f}"
    return item


CURRENT_SQL = """
    SELECT p.brand, p.sku, p.spu, p.name, p.color, p.list_price_cents,
           e.actual_price_cents, e.recorded_at, e.batch_id
    FROM products p
    JOIN current_prices c ON c.brand=p.brand AND c.sku=p.sku
    JOIN price_events e ON e.id=c.event_id
"""


def current_prices(database: Path, skus: list[str] | None = None) -> list[dict[str, object]]:
    if not database.is_file():
        return []
    with closing(_connect(database)) as connection:
        if skus is None:
            rows = connection.execute(CURRENT_SQL + " ORDER BY p.brand, p.sku").fetchall()
        elif not skus:
            return []
        else:
            placeholders = ",".join("?" for _ in skus)
            rows = connection.execute(CURRENT_SQL + f" WHERE p.sku IN ({placeholders}) ORDER BY p.brand, p.sku",
                                      skus).fetchall()
        return [_record(row) for row in rows]


def price_status(database: Path) -> dict[str, object]:
    if not database.is_file():
        return {"products": 0, "priced": 0, "changes": 0, "latest_import": ""}
    with closing(_connect(database)) as connection:
        products = connection.execute("SELECT COUNT(*) FROM products").fetchone()[0]
        priced = connection.execute("SELECT COUNT(*) FROM current_prices").fetchone()[0]
        changes = connection.execute("SELECT COUNT(*) FROM price_events").fetchone()[0]
        latest = connection.execute("SELECT imported_at FROM price_imports ORDER BY rowid DESC LIMIT 1").fetchone()
        return {"products": products, "priced": priced, "changes": changes,
                "latest_import": latest[0] if latest else ""}


ACTUAL_PRICE_FILTER = re.compile(
    r"(?:请问|帮我找|查找|查一下|查询|找出|找|列出)?\s*"
    r"(?:哪些|所有)?\s*(?:商品|产品)?\s*"
    r"(?:实际售价|实际价格|实际价|当前售价)\s*"
    r"(?P<prefix>是|为|等于|在|不超过|不低于|低于|高于|超过|大于|小于|至少|至多)?\s*"
    r"[¥￥]?\s*(?P<amount>\d+(?:\.\d{1,2})?)\s*元?\s*"
    r"(?P<suffix>以内|以下|以上|及以下|及以上)?\s*"
    r"(?:的)?\s*(?:商品|产品)?\s*(?:有哪些|是什么|有谁|吗)?[？?]?"
)


def _actual_price_filter(text: str) -> tuple[str, int] | None:
    match = ACTUAL_PRICE_FILTER.fullmatch(text)
    if match is None:
        return None
    prefix, suffix = match.group("prefix"), match.group("suffix")
    if prefix in {"低于", "小于"}:
        operator = "<"
    elif prefix in {"高于", "超过", "大于"}:
        operator = ">"
    elif prefix in {"不超过", "至多"} or suffix in {"以内", "以下", "及以下"}:
        operator = "<="
    elif prefix in {"不低于", "至少"} or suffix in {"以上", "及以上"}:
        operator = ">="
    else:
        operator = "="
    return operator, int(Decimal(match.group("amount")) * 100)


def answer_price_question(database: Path, query: str) -> dict[str, object] | None:
    """Handle the supported structured price questions before visual search."""
    text = query.strip()
    gap_question = ("吊牌价" in text and
                    any(word in text for word in ("实际售价", "实际价格", "实际价")) and
                    any(word in text for word in ("相差最多", "差额最大", "差价最大")))
    history_match = re.search(r"(.+?)(?:的)?(?:历史价格|价格历史|改价记录|历次改价)$", text)
    current_match = re.search(
        r"(.+?)(?:的)?(?:目前|现在|最新)?(?:实际售价|实际价格|实际价)(?:是多少|多少|呢|？|\?)?$", text)
    price_filter = _actual_price_filter(text)
    if not (gap_question or history_match or current_match or price_filter):
        return None
    if not database.is_file():
        return {"kind": "not_ready", "results": []}
    with closing(_connect(database)) as connection:
        if gap_question:
            rows = connection.execute(CURRENT_SQL + """
                WHERE p.list_price_cents IS NOT NULL
                ORDER BY (p.list_price_cents - e.actual_price_cents) DESC, p.brand, p.sku
                LIMIT 10
            """).fetchall()
            return {"kind": "gap_ranking", "results": [_record(row) for row in rows]}

        if price_filter:
            operator, cents = price_filter
            condition = f"e.actual_price_cents {operator} ?"
            total = connection.execute("SELECT COUNT(*) FROM current_prices c "
                                       "JOIN price_events e ON e.id=c.event_id "
                                       f"WHERE {condition}", (cents,)).fetchone()[0]
            rows = connection.execute(CURRENT_SQL + f" WHERE {condition} "
                                      "ORDER BY e.actual_price_cents, p.brand, p.sku LIMIT 100",
                                      (cents,)).fetchall()
            return {"kind": "actual_price_filter", "operator": operator,
                    "amount": f"{Decimal(cents) / 100:.2f}", "total": total,
                    "results": [_record(row) for row in rows]}

        match = history_match or current_match
        target = match.group(1).strip(" ，,：:？?")
        target = re.sub(r"^(?:查一下|查询|请问|告诉我|帮我查|看看)", "", target).strip()
        target = re.sub(r"(?:这个商品|这款商品|这件商品|商品|它|他|的)+$", "", target).strip()
        if not target:
            return None
        if history_match:
            matches = connection.execute("""
                SELECT brand, sku FROM products
                WHERE sku=? OR name LIKE ? OR spu=?
                ORDER BY brand, sku LIMIT 30
            """, (target, f"%{target}%", target)).fetchall()
            history = []
            for product in matches:
                events = connection.execute("""
                    SELECT p.brand, p.sku, p.spu, p.name, p.color, e.list_price_cents,
                           e.actual_price_cents, e.recorded_at, e.batch_id,
                           i.activity_name
                    FROM price_events e JOIN products p ON p.brand=e.brand AND p.sku=e.sku
                    JOIN price_imports i ON i.batch_id=e.batch_id
                    WHERE e.brand=? AND e.sku=? ORDER BY e.id DESC LIMIT 20
                """, (product["brand"], product["sku"])).fetchall()
                history.extend(_record(row) for row in events)
            return {"kind": "price_history", "target": target, "results": history}
        rows = connection.execute(CURRENT_SQL + """
            WHERE p.sku=? OR p.name LIKE ? OR p.spu=?
            ORDER BY CASE WHEN p.sku=? THEN 0 ELSE 1 END, p.brand, p.sku
            LIMIT 30
        """, (target, f"%{target}%", target, target)).fetchall()
        return {"kind": "current_price", "target": target,
                "results": [_record(row) for row in rows]}
