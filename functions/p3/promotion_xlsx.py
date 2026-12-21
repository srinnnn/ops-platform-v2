"""In-memory I/O for the narrow, values-only promotion workbook format."""

from io import BytesIO
import re
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from defusedxml.ElementTree import iterparse
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.writer.excel import ExcelWriter, WorksheetWriter


class WorkbookError(ValueError):
    """Only fixed, operator-facing messages may cross the HTTP boundary."""


MAX_FILE_BYTES = 1_500_000
_PARTS = re.compile(
    r"\[Content_Types\]\.xml|_rels/\.rels|docProps/(?:core|app|custom)\.xml|"
    r"xl/(?:_rels/workbook\.xml\.rels|(?:workbook|styles|sharedStrings|theme/theme1|worksheets/sheet[1-9])\.xml)"
)
_UNSAFE = "请使用本次下载的模板，只粘贴值，移除公式、外链、宏、隐藏项和合并单元格。"
_OVERSIZE = "表格过大，请去除多余格式和空行后重试。请勿拆分商品清单。"
_ALIASES = {
    "PLU": "商品编码", "*商品编码": "商品编码", "*商品编码\n（请使用文本格式）": "商品编码",
    "Gender": "性别", "Gig-on Price RMB": "目标售价", "状态": "商品状态", "系统BANNER": "原标签",
}


def _inspect(part, sheet):
    # Reject ambiguous cells before openpyxl can silently overwrite or skip them.
    row = column = depth = cells = nodes = 0
    shared = False
    for event, element in iterparse(part, events=("start", "end"), forbid_dtd=True):
        tag = element.tag.rsplit("}", 1)[-1]
        if event == "end":
            # A negative shared-string index would otherwise silently select a different value.
            if sheet and shared and tag == "v" and not re.fullmatch(r"[0-9]{1,8}", element.text or ""):
                raise WorkbookError(_UNSAFE)
            # Our drop-downs contain literal choices only, never calculated ranges.
            if tag == "formula1" and not re.fullmatch(r'"[\u4e00-\u9fff]+(,[\u4e00-\u9fff]+)+"', element.text or ""):
                raise WorkbookError(_UNSAFE)
            element.clear()
            depth -= 1
            continue
        depth += 1
        nodes += 1
        if depth > 48 or nodes > 500_000:
            raise WorkbookError(_OVERSIZE)
        if tag in {"f", "formula", "formula2", "definedName", "mergeCell", "hyperlink", "externalReference"}:
            raise WorkbookError(_UNSAFE)
        if tag == "Relationship" and (element.get("TargetMode", "Internal") != "Internal"
                                      or ":" in element.get("Target", "")):
            raise WorkbookError(_UNSAFE)
        if tag in {"Default", "Override"} and "macro" in element.get("ContentType", "").lower():
            raise WorkbookError(_UNSAFE)
        if not sheet:
            continue
        if tag == "sheetFormatPr" and element.get("zeroHeight", "0") not in ("0", "false"):
            raise WorkbookError(_UNSAFE)
        if tag in {"row", "col"} and element.get("hidden", "0") not in ("0", "false"):
            raise WorkbookError(_UNSAFE)
        if tag == "row":
            index = int(element.get("r", "0"))
            if not row < index <= 20_001:
                raise WorkbookError(_OVERSIZE)
            row, column = index, 0
        if tag == "c":
            cell = element.get("r", "")
            if (not re.fullmatch(r"[A-L][1-9][0-9]{0,4}", cell)
                    or int(cell[1:]) != row or ord(cell[0]) <= column):
                raise WorkbookError(_UNSAFE)
            shared = element.get("t") == "s"
            column = ord(cell[0])
            cells += 1
    return cells


def _inspect_archive(raw):
    if not isinstance(raw, bytes) or not raw.startswith(b"PK\x03\x04"):
        raise WorkbookError("请选择按模板填写的 .xlsx 文件。")
    if len(raw) > MAX_FILE_BYTES:
        raise WorkbookError(_OVERSIZE)
    with ZipFile(BytesIO(raw)) as archive:
        entries = archive.infolist()
        if len(entries) > 48 or sum(e.file_size for e in entries) > 16 * 1024**2:
            raise WorkbookError(_OVERSIZE)
        if len({e.filename.casefold() for e in entries}) != len(entries):
            raise WorkbookError(_UNSAFE)
        cells = 0
        for item in entries:
            if item.is_dir():
                continue
            if (not _PARTS.fullmatch(item.filename) or item.flag_bits & 1
                    or item.compress_type not in (ZIP_STORED, ZIP_DEFLATED)):
                raise WorkbookError(_UNSAFE)
            sheet = item.filename.startswith("xl/worksheets/")
            if not sheet and item.filename != "xl/sharedStrings.xml" and item.file_size > 1024**2:
                raise WorkbookError(_OVERSIZE)
            with archive.open(item) as part:
                cells += _inspect(part, sheet)
            if cells > 140_000:
                raise WorkbookError(_OVERSIZE)


def _read_table(sheet, expected):
    sheet.reset_dimensions()  # The reported used range may omit populated rows.
    rows = sheet.iter_rows()
    headers = [_ALIASES.get(c.value, c.value) for c in next(rows, ())]
    while headers and headers[-1] is None:
        headers.pop()
    if set(headers) != set(expected) or len(headers) != len(expected):
        raise WorkbookError(f"「{sheet.title}」第 1 行表头缺少、重复或多出列，请对照模板。")
    used = 0
    for number, cells in enumerate(rows, 2):
        record = dict.fromkeys(headers, "")
        for index, cell in enumerate(cells):
            value = cell.value
            if value is None or value == "":
                continue
            if index >= len(headers):
                raise WorkbookError(f"「{sheet.title}」第 {number} 行有表头以外的数据，请检查。")
            field = headers[index]
            if type(value) is int and 0 <= value <= 10_000_000:
                record[field] = value
                continue
            if (cell.data_type != "s" or not isinstance(value, str) or len(value) > 2048
                    or value != value.strip() or not value.isprintable() or value.startswith(("=", "+", "-", "@"))):
                raise WorkbookError(f"「{sheet.title}」第 {number} 行「{field}」请用纯文本填写，去掉首尾空格和公式。")
            used += len(value)
            if used > 4_000_000:
                raise WorkbookError(_OVERSIZE)
            record[field] = value
        if any(v != "" for v in record.values()):
            yield number, record


def read_tables(raw, layout):
    """Validate the container before parsing. Never open a URL or extract a part to disk."""
    try:
        _inspect_archive(raw)
        book = load_workbook(BytesIO(raw), read_only=True, data_only=False, keep_links=False)
        try:
            if (set(book.sheetnames) != set(layout) or len(book.sheetnames) != len(layout)
                    or any(s.sheet_state != "visible" for s in book)):
                raise WorkbookError("活动类型或工作表不符，请重新下载当前活动模板，保留全部工作表。")
            return {name: list(_read_table(book[name], fields)) for name, fields in layout.items()}
        finally:
            book.close()
    except WorkbookError:
        raise
    except Exception:
        # Parser errors may include source text. Return neither content nor library diagnostics.
        raise WorkbookError("文件无法读取，请用本次模板另存为未加密的 .xlsx 文件后重试。") from None


_HEADER_FILL = PatternFill("solid", fgColor="184671")
_HEADER_FONT = Font(name="微软雅黑", color="FFFFFF", bold=True, size=11)
_INPUT_FILL = PatternFill("solid", fgColor="EAF4FF")
_WRAP = Alignment(vertical="center", wrap_text=True)


def new_book():
    book = Workbook()
    book.remove(book.active)
    return book


def table(book, name, headers, rows=(), *, widths=(), editable=()):
    sheet = book.create_sheet(name)
    sheet.freeze_panes = "A2"
    sheet.row_dimensions[1].height = 25
    for col, header in enumerate(headers, 1):
        dim = sheet.column_dimensions[get_column_letter(col)]
        dim.width = widths[col - 1] if col <= len(widths) else 24
        dim.number_format = "@"
        cell = sheet.cell(1, col, header)
        cell.fill, cell.font, cell.alignment = _HEADER_FILL, _HEADER_FONT, _WRAP
    for index, values in enumerate(rows, 2):
        for col, value in enumerate(values, 1):
            cell = sheet.cell(index, col)
            rendered = str(value) if value is not None else ""
            if len(rendered) > 32_767:
                raise WorkbookError("单元格内容超出表格上限，请检查标签和链接长度。")
            cell.value = rendered
            cell.data_type, cell.number_format = "s", "@"
            if col == 2 and values[0] in editable:
                cell.fill = _INPUT_FILL
            if name in ("活动设置", "核对说明"):
                cell.alignment = _WRAP
        if name in ("活动设置", "核对说明"):
            sheet.row_dimensions[index].height = 30
    return sheet


class _ReviewWriter(ExcelWriter):
    """Stream our values-only sheets directly to the archive without openpyxl temp files."""

    def write_worksheet(self, ws):
        with self._archive.open(ws.path[1:], "w") as stream:
            writer = WorksheetWriter(ws, out=stream)
            writer.write()
        ws._rels = writer._rels
        self.manifest.append(ws)


def workbook_bytes(book):
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        _ReviewWriter(book, archive).save()
    book.close()
    return output.getvalue()
