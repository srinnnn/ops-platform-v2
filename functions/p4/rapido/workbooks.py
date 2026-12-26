"""在内存中检查工作簿，同时读取公式和 Excel 已保存的计算结果。"""

from contextlib import ExitStack
from datetime import date, time, timedelta
from io import BytesIO
import math
import re
import stat
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from defusedxml import ElementTree as ET
from openpyxl import Workbook, load_workbook
from openpyxl.utils.cell import column_index_from_string
from openpyxl.utils.datetime import CALENDAR_MAC_1904, to_excel

from .domain import MAX_WORKBOOK_BYTES


def _check_sheet(xml):
    # Declared dimensions are untrusted. Bound physical coordinates before openpyxl
    # allocates the empty cells between two distant rows or columns.
    previous = 0
    for _, element in ET.iterparse(BytesIO(xml)):
        tag = element.tag.rsplit("}", 1)[-1]
        if tag == "row":
            number = int(element.get("r", previous + 1))
            if not previous < number <= 300000:
                raise ValueError
            previous = number
        elif tag == "c":
            address = element.get("r", "")
            match = re.fullmatch(r"([A-Za-z]{1,3})([0-9]{1,6})", address)
            if not match or column_index_from_string(match[1]) > 16384 or not 1 <= int(match[2]) <= 300000:
                raise ValueError
        elif tag == "f" and re.search(r"\[[^\]]+\][^!]*!", element.text or ""):
            raise ValueError
        element.clear()


def _check_package(raw):
    with ZipFile(BytesIO(raw)) as archive:
        entries = archive.infolist()
        if len(entries) > 2000 or sum(item.file_size for item in entries) > 64 * 1024**2:
            raise ValueError
        names = set()
        for item in entries:
            name = item.filename.casefold()
            if (name in names or not name or item.filename != item.orig_filename or "\\" in name or ":" in name
                    or any(p in ("", ".", "..") for p in name.removesuffix("/").split("/"))
                    or stat.S_ISLNK(item.external_attr >> 16) or item.flag_bits & 1
                    or item.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                    or name.startswith(("xl/externallinks/", "xl/macrosheets/", "xl/activex/", "xl/embeddings/"))
                    or "vbaproject" in name):
                raise ValueError
            names.add(name)
            if item.is_dir() or name.startswith("xl/media/") and name.endswith((".jpg", ".png", ".jpeg", ".gif")):
                continue
            xml = archive.read(item)
            if re.search(br"<!DOCTYPE|<!ENTITY|\x00", xml, re.I):
                raise ValueError
            if name.endswith(".rels"):
                for rel in ET.fromstring(xml):
                    if (rel.get("TargetMode", "Internal") != "Internal" or ":" in rel.get("Target", "")
                            or rel.get("Target", "").startswith("//")):
                        raise ValueError
            elif name == "[content_types].xml":
                types = [node.get("ContentType", "").lower() for node in ET.fromstring(xml)]
                if ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" not in types
                        or any("macro" in mime or "vba" in mime for mime in types)):
                    raise ValueError
            elif name == "xl/workbook.xml" and ET.fromstring(xml).find("{*}externalReferences") is not None:
                raise ValueError
            elif name.startswith("xl/worksheets/") and name.endswith(".xml"):
                _check_sheet(xml)


def _cell(formula, cached, epoch, preserve_errors):
    value = cached.value
    if formula.data_type == "f" and value is None:
        if not preserve_errors:
            raise ValueError
        return "#未缓存结果"
    if cached.data_type == "e" and not preserve_errors:
        raise ValueError
    if isinstance(value, (date, time, timedelta)):
        return to_excel(value, epoch)
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError
    return "" if value is None else value


def read_workbook_sheets(raw: bytes, *, preserve_errors=True) -> list[dict]:
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_WORKBOOK_BYTES:
        raise ValueError("请上传不超过 10 MiB 的 .xlsx 文件。")
    try:
        _check_package(raw)
        with ExitStack() as stack:
            books = []
            for data_only in (False, True):
                book = load_workbook(BytesIO(raw), read_only=True, data_only=data_only, keep_links=False)
                stack.callback(book.close)
                books.append(book)
            sheets = []
            for sheet, cache in zip(books[0].worksheets, books[1].worksheets, strict=True):
                sheet.reset_dimensions()
                cache.reset_dimensions()
                rows = []
                for formulas, values in zip(sheet.rows, cache.rows, strict=True):
                    row = [_cell(f, v, book.epoch, preserve_errors) for f, v in zip(formulas, values, strict=True)]
                    while row and row[-1] == "":
                        row.pop()
                    rows.append(row)
                sheets.append({"name": sheet.title, "rows": rows, "date1904": book.epoch == CALENDAR_MAC_1904})
            if not sheets:
                raise ValueError
            return sheets
    except Exception:
        raise ValueError("无法读取工作簿，请检查表格大小、公式缓存和错误值，移除宏与外部链接后另存为 .xlsx。") from None


def workbook_bytes(book):
    # The default openpyxl writer stages each worksheet XML in a temporary file.
    from openpyxl.writer.excel import ExcelWriter, WorksheetWriter

    class MemoryWriter(ExcelWriter):
        def write_worksheet(self, sheet):
            with self._archive.open(sheet.path[1:], "w") as stream:
                writer = WorksheetWriter(sheet, out=stream)
                writer.write()
            sheet._rels = writer._rels
            self.manifest.append(sheet)

    result = BytesIO()
    with ZipFile(result, "w", ZIP_DEFLATED) as archive:
        MemoryWriter(book, archive).write_data()
    return result.getvalue()


def build_generated_products_xlsx(output_sheet: dict) -> bytes:
    book = Workbook()
    sheet = book.active
    sheet.title = "生成商品信息"
    for number, row in enumerate(output_sheet["rows"], 1):
        if len(row) != 12:
            raise ValueError("生成商品信息应包含 12 列。")
        for index, value in enumerate(row, 1):
            cell = sheet.cell(number, index, "" if value is None else str(value))
            cell.data_type = "s"
            cell.number_format = "@"
    return workbook_bytes(book)
