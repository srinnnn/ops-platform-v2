"""Create BAPE import sheets in memory from the exact reviewed merchant blanks."""

from copy import copy
from hashlib import sha256
from io import BytesIO
import re
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl import load_workbook
from openpyxl.utils import get_column_letter

from .promotion_preview import _template_columns
from .promotion_xlsx import WorkbookError
from .sale_preview import _price
from .validation import promotion_plu, promotion_text

# Digests bind the entire original, including relationships, validations and the
# text formats. Never parse an arbitrary uploaded file as an approved blank.
_DIGESTS = {
    "COUPON": "d6584c24e56e7ace092f489516aca5b1c58310f3a33f6db0f741b9a69115ee9b",
    "SALE": "509402764913e4cef5e672c4734052d79ed8423b6a4aee4fa109682ce0dc1e9b",
}
_SHEET = "xl/worksheets/sheet2.xml"
_CHANGED = "商城空模板已变化，请核实当前店铺的模板版本后重新预览。"
_UNSAFE = "无法核实导入表与本次确认内容一致，请核对原始商品清单和变更项。"


def _cells(step, rows, columns):
    result = []
    seen = set()
    for row in rows:
        code = promotion_plu(row["plu"], "plu")
        if code in seen:
            raise WorkbookError(_UNSAFE)
        seen.add(code)
        values = {columns["plu"]: code}
        if step == "prices":
            price = row["target_price"]
            if not price or _price(price) != price or not _price(row["current_price"]):
                raise WorkbookError(_UNSAFE)
            values[columns["price"]] = price
        if step == "banners":
            labels = row["after_banners"]
            if (not isinstance(labels, list) or not labels or not isinstance(row["before_banners"], list)
                    or len(set(labels)) != len(labels) or not set(row["before_banners"]) <= set(labels)):
                raise WorkbookError(_UNSAFE)
            joined = ",".join(promotion_text(label, "banner") for label in labels)
            if len(joined.encode("utf-16le")) > 65534:
                raise WorkbookError("单款标签过长，请核对后再执行。")
            values[columns["banner"]] = joined
        result.append(values)
    if len(result) > 10_000 or (step == "goods" and not result):
        raise WorkbookError(_UNSAFE)
    return result


def _row_xml(index, values, style):
    cells = []
    for column, value in sorted(values.items()):
        ref = get_column_letter(column) + str(index)
        cells.append(f'<c r="{ref}" s="{style}" t="inlineStr"><is><t>{escape(value)}</t></is></c>')
    return f'<row r="{index}">{"".join(cells)}</row>'


def _patch(raw, header_row, rows, style):
    # Both verified files put the import sheet second. Only replace data rows
    # and the used range. Re-saving the workbook would rewrite auxiliary sheets.
    output = BytesIO()
    with ZipFile(BytesIO(raw)) as original, ZipFile(output, "w", ZIP_DEFLATED) as new:
        for part in original.infolist():
            content = original.read(part)
            if part.filename == _SHEET:
                prefix, _, body = content.decode("utf-8").partition("<sheetData>")
                data, _, tail = body.partition("</sheetData>")
                headers = data.split("</row>", header_row)
                if not tail or len(headers) != header_row + 1:
                    raise WorkbookError(_CHANGED)
                last = header_row + len(rows)
                prefix, count = re.subn(r'(<dimension ref="A1:[A-Z]+)\d+"', rf'\g<1>{last}"', prefix)
                if count != 1:
                    raise WorkbookError(_CHANGED)
                preserved = "</row>".join(headers[:header_row]) + "</row>"
                lines = "".join(_row_xml(i, row, style) for i, row in enumerate(rows, header_row + 1))
                content = f"{prefix}<sheetData>{preserved}{lines}</sheetData>{tail}".encode("utf-8")
            new.writestr(copy(part), content)
    return output.getvalue()


def _readback(content, sheet_name, header_row, rows):
    book = load_workbook(BytesIO(content), read_only=True, keep_links=False)
    try:
        sheet = book[sheet_name]
        if sheet.max_row != header_row + len(rows):
            raise WorkbookError(_UNSAFE)
        for expected, cells in zip(rows, sheet.iter_rows(min_row=header_row + 1), strict=True):
            actual = {}
            for cell in cells:
                if cell.value is not None:
                    if cell.data_type != "s" or cell.number_format != "@":
                        raise WorkbookError(_UNSAFE)
                    actual[cell.column] = cell.value
            if actual != expected:
                raise WorkbookError(_UNSAFE)
    finally:
        book.close()


class MerchantTemplate:
    def __init__(self, family, raw):
        if (family not in _DIGESTS or not isinstance(raw, bytes)
                or sha256(raw).hexdigest() != _DIGESTS[family]):
            raise ValueError(_CHANGED)
        self.raw = raw
        self.digest = _DIGESTS[family]
        self.sale = family == "SALE"
        self.header_row = 2 if self.sale else 1
        # The pinned SPU file uses text column style 2. The coupon file uses
        # custom text style 3 on the item-code placeholder row.
        self.style = 2 if self.sale else 3
        book = load_workbook(BytesIO(raw), read_only=True, keep_links=False)
        try:
            sheet = book.worksheets[1]
            self.sheet_name = sheet.title
            headers = [cell.value for cell in sheet[self.header_row]]
            self.columns = _template_columns({"sheet": sheet.title, "headers": headers}, self.sale)
        finally:
            book.close()

    def render(self, step, rows):
        if step not in (("prices", "banners") if self.sale else ("goods",)):
            raise WorkbookError(_CHANGED)
        expected = _cells(step, rows, self.columns)
        content = _patch(self.raw, self.header_row, expected, self.style)
        _readback(content, self.sheet_name, self.header_row, expected)
        return content
