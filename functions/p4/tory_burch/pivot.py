"""写出无外部引用的 Office Open XML 工作簿及原生数据透视表。"""

from datetime import date
from io import BytesIO
from itertools import chain
import re
from string import ascii_uppercase
from xml.etree.ElementTree import Element, SubElement, tostring
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED


_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PACKAGE = "http://schemas.openxmlformats.org/package/2006"
_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml."
_CACHE = "pivotCache/pivotCacheDefinition1.xml"
_RECORDS = "pivotCache/pivotCacheRecords1.xml"
_TABLE = "pivotTables/pivotTable1.xml"
_SOURCE = "worksheets/sheet1.xml"
_SUMMARY = "worksheets/sheet2.xml"
_XML_ESCAPE = re.compile(r"_(?=x[0-9a-fA-F]{4}_)")


def _part(path):
    # 同一任务重建制品时不引入当前时间。
    info = ZipInfo(path)
    info.compress_type = ZIP_DEFLATED
    return info


def _save(book, path, root):
    book.writestr(_part(path), tostring(root, encoding="utf-8", xml_declaration=True))


def _relationships(book, path, links):
    root = Element("Relationships", xmlns=f"{_PACKAGE}/relationships")
    for i, (kind, target) in enumerate(links, 1):
        SubElement(root, "Relationship", Id=f"rId{i}", Type=f"{_REL}/{kind}", Target=target)
    _save(book, path, root)


def _package(book, title):
    types = Element("Types", xmlns=f"{_PACKAGE}/content-types")
    SubElement(types, "Default", Extension="rels",
               ContentType="application/vnd.openxmlformats-package.relationships+xml")
    SubElement(types, "Default", Extension="xml", ContentType="application/xml")
    for path, kind in (("workbook.xml", "sheet.main"), ("styles.xml", "styles"),
                       (_SOURCE, "worksheet"), (_SUMMARY, "worksheet"),
                       (_CACHE, "pivotCacheDefinition"), (_RECORDS, "pivotCacheRecords"),
                       (_TABLE, "pivotTable")):
        SubElement(types, "Override", PartName=f"/xl/{path}", ContentType=f"{_MIME}{kind}+xml")
    _save(book, "[Content_Types].xml", types)

    _relationships(book, "_rels/.rels", [("officeDocument", "xl/workbook.xml")])
    _relationships(book, "xl/_rels/workbook.xml.rels", [
        ("worksheet", _SOURCE), ("worksheet", _SUMMARY),
        ("pivotCacheDefinition", _CACHE), ("styles", "styles.xml")])
    _relationships(book, "xl/worksheets/_rels/sheet2.xml.rels", [("pivotTable", "../" + _TABLE)])
    _relationships(book, "xl/pivotTables/_rels/pivotTable1.xml.rels",
                   [("pivotCacheDefinition", "../" + _CACHE)])
    _relationships(book, "xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels",
                   [("pivotCacheRecords", "pivotCacheRecords1.xml")])

    root = Element("workbook", xmlns=_MAIN, **{"xmlns:r": _REL})
    SubElement(SubElement(root, "bookViews"), "workbookView", activeTab="1")
    sheets = SubElement(root, "sheets")
    for i, name in enumerate((title, "Sheet1"), 1):
        SubElement(sheets, "sheet", name=name, sheetId=str(i), **{"r:id": f"rId{i}"})
    SubElement(SubElement(root, "pivotCaches"), "pivotCache", cacheId="0", **{"r:id": "rId3"})
    _save(book, "xl/workbook.xml", root)
    book.writestr(_part("xl/styles.xml"), f"""<styleSheet xmlns="{_MAIN}">
      <fonts count="2"><font><sz val="11"/><name val="宋体"/></font>
        <font><b/><sz val="11"/><name val="宋体"/></font></fonts>
      <fills count="3"><fill><patternFill patternType="none"/></fill>
        <fill><patternFill patternType="gray125"/></fill>
        <fill><patternFill patternType="solid"><fgColor rgb="FFD9EAF7"/></patternFill></fill></fills>
      <borders count="1"><border/></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="3">
        <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
        <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
        <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFill="1" applyFont="1"/>
      </cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>""")


def _literal(text):
    # Excel 对 _xNNNN_ 有特殊转义，原文中的下划线需单独保护。
    return _XML_ESCAPE.sub("_x005F_", text)


def _cell(address, value, highlight):
    if value is None:
        return ""
    if isinstance(value, date):
        serial = (value - date(1899, 12, 30)).days
        return f'<c r="{address}" s="1"><v>{serial}</v></c>'
    style = ' s="2"' if highlight else ""
    if isinstance(value, str):
        # 用户提供的文字始终是字符串，即使以等号开头也不能成为公式。
        text = escape(_literal(value)).replace("\r", "&#13;")
        return f'<c r="{address}"{style} t="inlineStr"><is><t xml:space="preserve">{text}</t></is></c>'
    return f'<c r="{address}"{style}><v>{value:f}</v></c>'


def _sheet(book, path, labels, rows, widths):
    source = path == _SOURCE
    ref = f"A1:{ascii_uppercase[len(labels)-1]}{len(rows)+1}"
    with book.open(_part("xl/" + path), "w") as stream:
        stream.write(f'<worksheet xmlns="{_MAIN}"><dimension ref="{ref}"/>'
                     f'<sheetViews><sheetView workbookViewId="0" tabSelected="{int(not source)}"/>'
                     '</sheetViews><sheetFormatPr defaultRowHeight="14"/><cols>'.encode())
        for i, width in enumerate(widths, 1):
            stream.write(f'<col min="{i}" max="{i}" width="{width}" customWidth="1"/>'.encode())
        stream.write(b"</cols><sheetData>")
        for i, values in enumerate(chain([labels], rows), 1):
            highlight = not source and i in (1, len(rows) + 1)
            cells = "".join(_cell(f"{col}{i}", value, highlight)
                            for col, value in zip(ascii_uppercase, values))
            stream.write(f'<row r="{i}">{cells}</row>'.encode())
        stream.write(b"</sheetData>")
        if source:
            stream.write(f'<autoFilter ref="{ref}"/>'.encode())
        stream.write(b"</worksheet>")
    return ref


def _shared_items(fields, name, values):
    field = SubElement(fields, "cacheField", name=name, numFmtId="0")
    items = SubElement(field, "sharedItems", count=str(len(values)), containsBlank="1")
    numbers = []
    for value in values:
        if value is None:
            SubElement(items, "m")
        elif isinstance(value, date):
            SubElement(items, "d", v=value.isoformat() + "T00:00:00")
            items.attrib.update(containsNonDate="0", containsDate="1")
        elif isinstance(value, str):
            SubElement(items, "s", v=_literal(value))
            if len(value) > 255:
                items.set("longText", "1")
        else:
            SubElement(items, "n", v=format(value, "f"))
            numbers.append(value)
    strings = any(isinstance(v, str) for v in values)
    if not strings:
        items.set("containsString", "0")
    if numbers:
        items.attrib.update(containsNumber="1", minValue=format(min(numbers), "f"),
                            maxValue=format(max(numbers), "f"))
        if all(n == n.to_integral_value() for n in numbers):
            items.set("containsInteger", "1")
        if strings:
            items.set("containsMixedTypes", "1")


def _cache(book, title, headers, rows, group):
    # 样表整列透视的尾部空白只需一条空记录。明细筛选区不包含这一行。
    count = len(rows) + 1
    ref = f"A1:{ascii_uppercase[len(headers)-1]}{count+1}"
    root = Element("pivotCacheDefinition", xmlns=_MAIN, createdVersion="5", refreshedVersion="5",
                   minRefreshableVersion="3", recordCount=str(count),
                   **{"xmlns:r": _REL, "r:id": "rId1"})
    source = SubElement(root, "cacheSource", type="worksheet")
    SubElement(source, "worksheetSource", ref=ref, sheet=title)
    fields = SubElement(root, "cacheFields", count=str(len(headers)))
    indices = []
    for i, name in enumerate(headers):
        values = dict.fromkeys(row[i] for row in rows)
        values[None] = None
        _shared_items(fields, name, values)
        indices.append({v: j for j, v in enumerate(values)})
    _save(book, "xl/" + _CACHE, root)
    with book.open(_part("xl/" + _RECORDS), "w") as stream:
        stream.write(f'<pivotCacheRecords xmlns="{_MAIN}" count="{count}">'.encode())
        for row in chain(rows, [[None] * len(headers)]):
            record = "".join(f'<x v="{index[value]}"/>' for index, value in zip(indices, row))
            stream.write(f"<r>{record}</r>".encode())
        stream.write(b"</pivotCacheRecords>")
    return indices[group]


def _table(book, headers, group, metrics, summary, ref, channels):
    root = Element("pivotTableDefinition", xmlns=_MAIN, name="数据透视表1", cacheId="0",
                   dataCaption="值", updatedVersion="5", minRefreshableVersion="3",
                   createdVersion="5", compact="0", outline="1", compactData="0", outlineData="1")
    SubElement(root, "location", ref=ref, firstHeaderRow="0", firstDataRow="1", firstDataCol="1")
    fields = SubElement(root, "pivotFields", count=str(len(headers)))
    for i, name in enumerate(headers):
        field = SubElement(fields, "pivotField", compact="0", showAll="0")
        if i == group:
            field.set("axis", "axisRow")
            items = SubElement(field, "items", count=str(len(summary)))
            for row in summary[:-1]:
                SubElement(items, "item", x=str(channels[row[0]]))
            SubElement(items, "item", t="default")
        if name in metrics:
            field.set("dataField", "1")
    SubElement(SubElement(root, "rowFields", count="1"), "field", x=str(group))
    row_items = SubElement(root, "rowItems", count=str(len(summary)))
    for i in range(len(summary) - 1):
        SubElement(SubElement(row_items, "i"), "x", v=str(i))
    SubElement(SubElement(row_items, "i", t="grand"), "x")
    SubElement(SubElement(root, "colFields", count="1"), "field", x="-2")
    col_items = SubElement(root, "colItems", count=str(len(metrics)))
    for i in range(len(metrics)):
        SubElement(SubElement(col_items, "i", i=str(i)), "x", v=str(i))
    data = SubElement(root, "dataFields", count=str(len(metrics)))
    for name in metrics:
        SubElement(data, "dataField", name="求和项:" + name, fld=str(headers.index(name)),
                   subtotal="sum", baseField="0", baseItem="0")
    SubElement(root, "pivotTableStyleInfo", name="PivotStylePreset2_Accent1",
               showRowHeaders="1", showColHeaders="1")
    # 多列指标在 Excel 刷新时默认多出一行“值”，按原表隐藏该行。
    extension = SubElement(SubElement(root, "extLst"), "ext",
                           uri="{962EF5D1-5CA2-4c93-8EF4-DBF5C05439D2}",
                           **{"xmlns:x14": "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"})
    SubElement(extension, "x14:pivotTableDefinition", hideValuesRow="1")
    _save(book, "xl/" + _TABLE, root)


def make_xlsx(title, headers, details, group, metrics, summary):
    buffer = BytesIO()
    with ZipFile(buffer, "w") as book:
        _package(book, title)
        widths = [14, 20, 42] + [max(14, len(name) * 2 + 4) for name in headers[3:]]
        _sheet(book, _SOURCE, headers, details, widths)
        labels = [headers[group], *("求和项:" + name for name in metrics)]
        visible = [["(空白)" if row[0] is None else row[0], *row[1:]] for row in summary]
        ref = _sheet(book, _SUMMARY, labels, visible, [24, 22, 16, 24])
        channels = _cache(book, title, headers, details, group)
        _table(book, headers, group, metrics, summary, ref, channels)
    return buffer.getvalue()
