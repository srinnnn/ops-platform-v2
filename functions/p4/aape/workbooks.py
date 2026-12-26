"""Bounded in-memory workbook handling for targets and catalog volumes."""

from collections import defaultdict
from contextlib import contextmanager
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from io import BytesIO
from itertools import islice
import re
import stat
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from openpyxl import load_workbook

from .domain import AapeReviewError, MIB, PriceMapping, STANDARD_LIMIT, WorkbookTooLarge


@dataclass
class TargetRow:
    row_number: int
    code: str
    product_code: str | None
    target_price: Decimal
    issues: list[str]

    @property
    def state(self):
        return "INVALID" if self.issues else "VALID"


def checked_members(archive: ZipFile, limit: int):
    names = set()
    total = 0
    for member in archive.infolist():
        name = member.filename
        if (not name or name != member.orig_filename or name.casefold() in names
                or "\\" in name or ":" in name
                or any(p in ("", ".", "..") for p in name.removesuffix("/").split("/"))
                or stat.S_ISLNK(member.external_attr >> 16) or member.flag_bits & 1
                or member.compress_type not in (ZIP_STORED, ZIP_DEFLATED)):
            raise AapeReviewError("AAPE_INVALID_ARCHIVE")
        names.add(name.casefold())
        total += member.file_size
        if total > limit:
            raise WorkbookTooLarge()
    return total


_FORBIDDEN_XML = re.compile(br"<!DOCTYPE|<!ENTITY|\x00|encoding\s*=\s*['\"]utf-?(16|32)", re.I)


def _check_xml(archive):
    for item in archive.infolist():
        if item.is_dir() or item.filename.lower().endswith((".png", ".jpg", ".jpeg", ".gif", ".bmp", ".emf")):
            continue
        with archive.open(item) as stream:
            tail = b""
            while chunk := stream.read(65536):
                block = tail + chunk
                if _FORBIDDEN_XML.search(block):
                    raise AapeReviewError("AAPE_WORKBOOK_INVALID")
                tail = block[-64:]


@contextmanager
def workbook(content: bytes, *, catalog_budget: int | None = None):
    if catalog_budget is None and len(content) > STANDARD_LIMIT:
        raise WorkbookTooLarge()
    try:
        with ZipFile(BytesIO(content)) as archive:
            if len(archive.infolist()) > 2000:
                raise WorkbookTooLarge()
            expanded = checked_members(archive, 80 * MIB if catalog_budget is None else catalog_budget)
            _check_xml(archive)
        book = load_workbook(BytesIO(content), read_only=True, data_only=False, keep_links=False)
        try:
            if len(book.sheetnames) > 64:
                raise WorkbookTooLarge()
            if not book.worksheets:
                raise AapeReviewError("AAPE_WORKBOOK_INVALID")
            for sheet in book.worksheets:
                # Worksheet dimensions can be stale or deliberately underreported.
                sheet.reset_dimensions()
            yield book, expanded
        finally:
            book.close()
    except AapeReviewError:
        raise
    except Exception as exc:
        # Malformed Office packages can fail during lazy iteration as well as loading.
        raise AapeReviewError("AAPE_WORKBOOK_INVALID") from exc


def cell_text(cell):
    if cell is None or cell.value is None:
        return ""
    if isinstance(cell.value, int) and re.fullmatch("0+", cell.number_format or ""):
        return str(cell.value).zfill(len(cell.number_format))
    return str(cell.value).strip(" ")


def amount(raw: str) -> Decimal:
    try:
        value = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError("INVALID_PRICE") from exc
    # Never round fractional cents or lose precision crossing the browser boundary.
    if (not value.is_finite() or value < 0 or value > Decimal("90071992547409.91")
            or value != value.quantize(Decimal("0.01")) or "_" in raw):
        raise ValueError("INVALID_PRICE")
    return value.quantize(Decimal("0.01"))


def check_filename(filename):
    if (not filename or not filename.lower().endswith(".xlsx")
            or re.search(r"[/\\\x00-\x1f]", filename)):
        raise AapeReviewError("AAPE_XLSX_REQUIRED")


def inspect_workbook(content: bytes, filename: str) -> dict:
    check_filename(filename)
    sheets = []
    with workbook(content) as (book, _):
        for sheet in book.worksheets:
            rows = []
            for number, row in enumerate(islice(sheet.iter_rows(max_row=8, max_col=40), 8), 1):
                values = [cell_text(cell) for cell in row]
                while values and not values[-1]:
                    values.pop()
                rows.append({"number": number, "values": values})
            sheets.append({"name": sheet.title, "rows": rows})
    return {"sha256": sha256(content).hexdigest(), "sheets": sheets, "mapping_confirmation_required": True}


def parse_price_rows(content: bytes, mapping: PriceMapping) -> list[TargetRow]:
    rows = []
    with workbook(content) as (book, _):
        if mapping.sheet not in [sheet.title for sheet in book.worksheets]:
            raise AapeReviewError("AAPE_SHEET_NOT_FOUND")
        sheet = book[mapping.sheet]
        columns = [mapping.code_column, mapping.price_column]
        if mapping.product_column:
            columns.append(mapping.product_column)
        source = sheet.iter_rows(min_row=mapping.header_row, max_col=max(columns), max_row=1048576)
        header = next(source, ())
        if not header or not all(cell_text(header[i - 1]) for i in columns):
            raise AapeReviewError("AAPE_INVALID_FIELD_MAPPING")
        for number, row in enumerate(source, mapping.header_row + 1):
            code_cell, price_cell = row[mapping.code_column - 1], row[mapping.price_column - 1]
            code, raw = cell_text(code_cell), cell_text(price_cell)
            product = cell_text(row[mapping.product_column - 1]) if mapping.product_column else None
            if not (code or raw or product):
                continue
            issues = []
            if not code or code_cell.data_type in ("e", "f"):
                issues.append("INVALID_CODE")
            if mapping.product_column and (not product or row[mapping.product_column - 1].data_type in ("e", "f")):
                issues.append("INVALID_PRODUCT")
            if price_cell.data_type == "f" or "=" in raw:
                raise AapeReviewError("AAPE_PRICE_FORMULA")
            if not raw.strip():
                raise AapeReviewError("AAPE_TARGET_REQUIRED")
            try:
                price = amount(raw)
            except ValueError as exc:
                raise AapeReviewError("AAPE_INVALID_PRICE") from exc
            rows.append(TargetRow(number, code, product, price, issues))
    prices = defaultdict(list)
    for row in rows:
        if row.code:
            prices[row.code].append(row.target_price)
    conflicts = {code for code, values in prices.items() if len(set(values)) > 1}
    for row in rows:
        if len(prices[row.code]) > 1:
            row.issues.append("MULTIPLE_PRICES" if row.code in conflicts else "DUPLICATE_CODE")
    return rows


def validate_workbook_mapping(content: bytes, mapping: PriceMapping) -> None:
    rows = parse_price_rows(content, mapping)
    if not any(row.code for row in rows):
        raise AapeReviewError("AAPE_TARGET_REQUIRED")
