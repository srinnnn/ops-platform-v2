"""Verify every product and SKU before selecting observations for comparison."""

from collections import defaultdict
from dataclasses import dataclass
from decimal import Decimal
from io import BytesIO
from zipfile import ZipFile

from .domain import BapeReviewError, CAPTURE_LIMIT, MIB
from .inventory import compute_inventory_sha256
from .workbooks import amount, cell_text, checked_members, workbook


SPU = {1: "商品编码", 2: "商品ID", 14: "价格类型", 24: "状态"}
SKU = {1: "商品编码", 2: "SKU编码", 3: "SKU ID", 5: "销售价", 6: "吊牌价", 7: "是否禁用"}


@dataclass(frozen=True, slots=True)
class Observation:
    product_code: str
    sku_code: str
    sku_id: str
    sale_price: Decimal
    tag_price: str
    enabled: bool


@dataclass
class CatalogSnapshot:
    products: int
    skus: int
    product_info: dict[str, tuple[str, str, str]]
    prices: dict[str, list[Observation]]


def _rows(sheet, headers):
    rows = sheet.iter_rows(max_col=max(headers), max_row=1048576)
    first = next(rows, ())
    if not first or any(cell_text(first[i - 1]) != name for i, name in headers.items()):
        raise ValueError("INVALID_CATALOG_HEADER")
    for row in rows:
        cells = [row[i - 1] for i in headers]
        if any(cell.data_type in ("e", "f") for cell in cells):
            raise ValueError("INVALID_CATALOG_CELL")
        values = [cell_text(cell) for cell in cells]
        if any(values):
            yield values


def parse_and_verify_catalog_zip(
    capture_bytes: bytes, *, expected_products: int, expected_skus: int, expected_parts: int,
    expected_inventory_sha256: str, target_codes: set[str], grain: str,
) -> CatalogSnapshot:
    products, skus = [], []
    product_info, prices = {}, defaultdict(list)
    product_ids, sku_ids, sku_codes = set(), set(), set()
    budget = 512 * MIB
    try:
        if len(capture_bytes) > CAPTURE_LIMIT:
            raise ValueError("CAPTURE_LIMIT")
        with ZipFile(BytesIO(capture_bytes)) as archive:
            if len(archive.infolist()) != expected_parts or not expected_parts:
                raise ValueError("INVALID_PARTS")
            checked_members(archive, budget)
            for member in archive.infolist():
                if not member.filename.lower().endswith(".xlsx"):
                    raise ValueError("INVALID_PART")
                with workbook(archive.read(member), catalog_budget=budget) as (book, size):
                    budget -= size
                    for code, pid, kind, status in _rows(book["SPU信息"], SPU):
                        if not all((code, pid, kind, status)) or pid in product_ids or code in product_info:
                            raise ValueError("INVALID_PRODUCT")
                        product_ids.add(pid)
                        products.append((pid, code))
                        product_info[code] = (pid, kind, status)
                    for code, sku, sid, raw, tag, disabled in _rows(book["SKU信息"], SKU):
                        if (not all((code, sku, sid)) or disabled not in ("是", "否")
                                or sid in sku_ids or sku in sku_codes):
                            raise ValueError("INVALID_SKU")
                        sku_ids.add(sid)
                        sku_codes.add(sku)
                        sale, enabled = amount(raw), disabled == "否"
                        skus.append((sid, sku, code, int(sale * 100), enabled))
                        key = code if grain == "PLU" else sku
                        if key in target_codes:
                            prices[key].append(Observation(code, sku, sid, sale, tag, enabled))
    except Exception as exc:
        raise BapeReviewError("BAPE_CAPTURE_INVALID") from exc

    if (len(products) != expected_products or len(skus) != expected_skus
            or any(row[2] not in product_info for row in skus)
            or compute_inventory_sha256(products, skus) != expected_inventory_sha256):
        raise BapeReviewError("BAPE_INVENTORY_CHANGED", 409)
    return CatalogSnapshot(len(products), len(skus), product_info, dict(prices))
