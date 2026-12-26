"""Read every CSV or Excel volume before selecting any target codes."""

import csv
from io import BytesIO, TextIOWrapper
from zipfile import BadZipFile, ZipFile
from zlib import error as ZlibError

from .domain import AapeReviewError, CAPTURE_LIMIT, MIB
from .workbooks import amount, cell_text, checked_members, workbook


_COLUMNS = {
    "商品编码": "product_code", "PLU编码": "product_code", "商品ID": "product_id",
    "SKU编码": "sku_code", "规格编码": "sku_code", "SKU ID": "sku_id", "SKUID": "sku_id",
    "销售价": "sale_price", "吊牌价": "tag_price", "是否禁用": "disabled",
    "状态": "status", "商品状态": "status", "SKU状态": "sku_status",
}


def _records(rows, required):
    header = next(rows, ())
    columns = {}
    for i, label in enumerate(header):
        key = _COLUMNS.get(label, label)
        if key in _COLUMNS.values() or key == "sale_price_cents":
            if key in columns:
                raise ValueError("DUPLICATE_COLUMN")
            columns[key] = i
    if not required <= columns.keys():
        raise ValueError("INVALID_CATALOG_HEADER")
    for row in rows:
        record = {key: row[i] if i < len(row) else "" for key, i in columns.items()}
        if any(record.values()):
            yield record


def _sheet_rows(sheet):
    for row in sheet.iter_rows(max_row=1048576):
        if any(cell.data_type in ("e", "f") for cell in row):
            raise ValueError("INVALID_CATALOG_CELL")
        yield [cell_text(cell) for cell in row]


def _observations(rows):
    for record in _records(rows, {"product_code", "sku_code"}):
        if ("sale_price" in record) == ("sale_price_cents" in record):
            raise ValueError("INVALID_PRICE_COLUMN")
        if "sale_price" in record:
            record["sale_price_cents"] = int(amount(record.pop("sale_price")) * 100)
        else:
            raw = record["sale_price_cents"]
            if not raw.isascii() or not raw.isdigit():
                raise ValueError("INVALID_PRICE")
            record["sale_price_cents"] = int(raw)
        if "disabled" in record:
            if "sku_status" in record:
                raise ValueError("DUPLICATE_STATUS")
            record["sku_status"] = {"是": 0, "否": 1}[record.pop("disabled")]
        elif "sku_status" in record:
            record["sku_status"] = {"0": 0, "1": 1}[record["sku_status"]]
        yield record


def parse_export_zip(content: bytes, *, expected_parts: int) -> list[dict]:
    if len(content) > CAPTURE_LIMIT:
        raise AapeReviewError("AAPE_UPLOAD_TOO_LARGE", 413)
    products, rows = {}, []
    budget = 512 * MIB
    try:
        with ZipFile(BytesIO(content)) as archive:
            checked_members(archive, budget)
            parts = [item for item in archive.infolist() if not item.is_dir()]
            if not parts or len(parts) != expected_parts:
                raise AapeReviewError("AAPE_INVENTORY_CHANGED", 409)
            for part in parts:
                if part.filename.lower().endswith(".csv"):
                    with archive.open(part) as stream, TextIOWrapper(stream, encoding="utf-8-sig", newline="") as text:
                        rows.extend(_observations(csv.reader(text, strict=True)))
                    budget -= part.file_size
                elif part.filename.lower().endswith(".xlsx"):
                    with workbook(archive.read(part), catalog_budget=budget) as (book, size):
                        budget -= size
                        if "SPU信息" in book.sheetnames:
                            source = _sheet_rows(book["SPU信息"])
                            for product in _records(source, {"product_code", "product_id", "status"}):
                                code = product["product_code"]
                                if not code or not product["product_id"] or code in products:
                                    raise ValueError("INVALID_PRODUCT")
                                products[code] = product
                            rows.extend(_observations(_sheet_rows(book["SKU信息"])))
                        else:
                            for sheet in book.worksheets:
                                rows.extend(_observations(_sheet_rows(sheet)))
                else:
                    raise ValueError("INVALID_PART")
                if budget < 0:
                    raise AapeReviewError("AAPE_UPLOAD_TOO_LARGE", 413)
        if products:
            if (set(products) != {row["product_code"] for row in rows}
                    or len({p["product_id"] for p in products.values()}) != len(products)):
                raise AapeReviewError("AAPE_INVENTORY_CHANGED", 409)
            for row in rows:
                product = products[row["product_code"]]
                row.update(product_id=product["product_id"], status=product["status"])
        return rows
    except AapeReviewError:
        raise
    except (ValueError, KeyError, OSError, RuntimeError, csv.Error, BadZipFile, EOFError, ZlibError) as exc:
        raise AapeReviewError("AAPE_CAPTURE_INVALID") from exc
