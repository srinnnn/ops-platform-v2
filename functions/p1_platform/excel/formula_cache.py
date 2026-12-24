"""只回填重算副本的公式缓存，不采用表格软件重新保存后的版式或公式。"""

from __future__ import annotations

import os
import posixpath
import re
import tempfile
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import cast
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from openpyxl import load_workbook
from openpyxl.cell.cell import ERROR_CODES
from openpyxl.formula.tokenizer import Tokenizer
from openpyxl.utils.cell import range_boundaries
from openpyxl.worksheet.formula import ArrayFormula

from .engine import SpreadsheetEngineError

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
_RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_CELL = re.compile(rb'(<c\b[^>]*\br="([^"]+)"[^>]*(?<!/)>)(.*?)(</c>)', re.DOTALL)
_VALUE = re.compile(rb"<(?:v|is)(?:\s[^>]*)?(?:/>|>.*?</(?:v|is)>)", re.DOTALL)
_TYPE = re.compile(rb'\s+t="[^"]*"')


def worksheet_parts(archive: ZipFile) -> dict[str, str]:
    """按 Sheet 名解析部件，避免假设两个工作簿的 sheetN.xml 编号相同。"""
    workbook = ET.fromstring(archive.read("xl/workbook.xml"))
    relationships = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
    targets = {
        node.attrib["Id"]: (
            node.attrib["Target"].lstrip("/")
            if node.attrib["Target"].startswith("/")
            else posixpath.normpath("xl/" + node.attrib["Target"])
        )
        for node in relationships
    }
    return {
        node.attrib["name"]: targets[node.attrib[_RID]]
        for node in workbook.findall("m:sheets/m:sheet", NS)
    }


@dataclass(frozen=True)
class FormulaIdentity:
    text: str
    array_range: tuple[int, int, int, int] | None = None


def formula_identity(value: object) -> FormulaIdentity | None:
    """同时识别普通公式与模板中已有的数组公式。"""
    if isinstance(value, ArrayFormula):
        if not isinstance(value.text, str):
            raise SpreadsheetEngineError("数组公式缺少表达式")
        bounds = range_boundaries(value.ref)
        if any(item is None for item in bounds):
            raise SpreadsheetEngineError("数组公式范围必须是明确的单元格区域")
        return FormulaIdentity(value.text, cast(tuple[int, int, int, int], bounds))
    if isinstance(value, str) and value.startswith("="):
        return FormulaIdentity(value)
    return None


def _formula_map(path: Path) -> dict[tuple[str, str], FormulaIdentity]:
    workbook = load_workbook(path, data_only=False, read_only=True)
    try:
        formulas: dict[tuple[str, str], FormulaIdentity] = {}
        for sheet in workbook:
            for row in sheet.iter_rows():
                for cell in row:
                    if cell.data_type == "f":
                        identity = formula_identity(cell.value)
                        if identity is None:
                            raise SpreadsheetEngineError("暂不支持数据表公式缓存回填")
                        bounds = identity.array_range
                        if bounds and (bounds[0] != bounds[2] or bounds[1] != bounds[3]):
                            raise SpreadsheetEngineError(
                                f"暂不支持多单元格数组输出：{sheet.title}!{cell.coordinate}"
                            )
                        formulas[sheet.title, cell.coordinate] = identity
        return formulas
    finally:
        workbook.close()


def _unquote_sheet(match: re.Match[str]) -> str:
    return match[1].replace("''", "'") + "!"


def _external_link_targets(path: Path) -> dict[str, str]:
    """Resolve workbook indexes by relationship identity; never open external files."""
    with ZipFile(path) as archive:
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        targets = {node.attrib["Id"]: node.attrib["Target"] for node in rels}
        result = {}
        for index, ref in enumerate(
            workbook.findall("m:externalReferences/m:externalReference", NS), 1
        ):
            target = targets[ref.attrib[_RID]]
            part = (
                target.lstrip("/") if target.startswith("/") else posixpath.normpath("xl/" + target)
            )
            links = ET.fromstring(
                archive.read(
                    posixpath.join(
                        posixpath.dirname(part), "_rels", posixpath.basename(part) + ".rels"
                    )
                )
            )
            paths = [
                n.attrib["Target"]
                for n in links
                if n.attrib.get("Type", "").endswith("/externalLinkPath")
            ]
            if len(paths) != 1:
                raise SpreadsheetEngineError("外部工作簿引用无法唯一核对")
            result[str(index)] = paths[0]
        return result


def _canonical_formula(
    formula: str, external_links: dict[str, str] | None = None
) -> tuple[tuple[str, str, str], ...]:
    """仅容忍引擎导出的函数大小写、已知前缀及 Sheet 引号差异。"""

    def replace_external(match: re.Match[str]) -> str:
        return "[" + (external_links or {}).get(match[1], match[1]) + "]"

    tokens = []
    for token in Tokenizer(formula).items:
        if token.type == "WHITE-SPACE":
            # Excel 中空格也可能是引用交集运算符，保留一个空格。
            value = " "
        elif token.type == "FUNC":
            value = token.value.upper().replace("_XLFN.", "").replace("_XLWS.", "")
        elif token.subtype == "RANGE":
            value = re.sub(r"'((?:[^']|'')*)'!", _unquote_sheet, token.value).upper()
            if external_links:
                value = re.sub(
                    r"^\[(\d+)\](?=[^!]*!)",
                    replace_external,
                    value,
                )
        else:
            value = token.value
        tokens.append((token.type, token.subtype, value))
    return tuple(tokens)


def _read_caches(archive: ZipFile, part: str) -> dict[str, tuple[str, str]]:
    shared: list[str] = []
    if "xl/sharedStrings.xml" in archive.namelist():
        root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
        shared = ["".join(item.itertext()) for item in root]
    result = {}
    root = ET.fromstring(archive.read(part))
    for cell in root.findall(".//m:sheetData/m:row/m:c", NS):
        if cell.find("m:f", NS) is None:
            continue
        kind = cell.get("t", "n")
        value = cell.find("m:v", NS)
        if kind == "inlineStr":
            inline = cell.find("m:is", NS)
            if inline is None:
                raise SpreadsheetEngineError(f"公式缓存缺失：{cell.get('r')}")
            kind, text = "str", "".join(inline.itertext())
        elif value is None:
            raise SpreadsheetEngineError(f"公式缓存缺失：{cell.get('r')}")
        else:
            text = value.text or ""
            if kind == "s":
                kind, text = "str", shared[int(text)]
        if kind == "n":
            try:
                if not Decimal(text).is_finite():
                    raise InvalidOperation
            except InvalidOperation as exc:
                raise SpreadsheetEngineError(f"无效数字公式缓存：{cell.get('r')}") from exc
        elif kind == "b":
            if text not in {"0", "1"}:
                raise SpreadsheetEngineError(f"无效布尔公式缓存：{cell.get('r')}")
        elif kind not in {"str", "e"}:
            raise SpreadsheetEngineError(f"不支持的公式缓存类型：{kind}")
        result[cell.attrib["r"]] = kind, text
    return result


def validate_formula_caches(path: Path) -> int:
    """空字符串缓存有效；缺失缓存、非法数字以及未知类型均阻断。"""
    total = 0
    with ZipFile(path) as archive:
        for part in worksheet_parts(archive).values():
            total += len(_read_caches(archive, part))
    return total


def _unchanged_error_literals(
    source: ZipFile,
    part: str,
    sheet: str,
    actual: dict[tuple[str, str], FormulaIdentity],
    caches: dict[str, tuple[str, str]],
    extras: set[str],
) -> bool:
    """Calc会将固定错误值导出为错误常量公式；只允许同位置、同错误的转换。

    不回填这些单元格，输出始终保留源文件的固定错误值与XML。
    """
    if not extras:
        return True
    cells = {
        cell.attrib["r"]: cell
        for cell in ET.fromstring(source.read(part)).findall(".//m:sheetData/m:row/m:c", NS)
    }
    for coordinate in extras:
        cell = cells.get(coordinate)
        if cell is None or cell.get("t") != "e" or cell.find("m:f", NS) is not None:
            return False
        value = cell.find("m:v", NS)
        error = value.text if value is not None else None
        if (
            error not in ERROR_CODES
            or actual.get((sheet, coordinate)) != FormulaIdentity("=" + str(error))
            or caches[coordinate] != ("e", error)
        ):
            return False
    return True


def merge_formula_caches(original: Path, calculated: Path) -> int:
    """验证公式身份后原子回填缓存；其余 ZIP 部件保持字节不变。"""
    expected = _formula_map(original)
    actual = _formula_map(calculated)
    expected_links, actual_links = (
        _external_link_targets(original),
        _external_link_targets(calculated),
    )
    for key, formula in expected.items():
        other = actual.get(key)
        if (
            other is None
            or formula.array_range != other.array_range
            or _canonical_formula(formula.text, expected_links)
            != _canonical_formula(other.text, actual_links)
        ):
            raise SpreadsheetEngineError(f"重算引擎改变了公式语义：{key[0]}!{key[1]}")
    descriptor, filename = tempfile.mkstemp(suffix=".xlsx", dir=original.parent)
    os.close(descriptor)
    temporary = Path(filename)
    count = 0
    try:
        with ZipFile(original) as source, ZipFile(calculated) as values:
            source_parts, value_parts = worksheet_parts(source), worksheet_parts(values)
            changes: dict[str, bytes] = {}
            for sheet, part in source_parts.items():
                if sheet not in value_parts:
                    raise SpreadsheetEngineError(f"重算副本缺少 Sheet：{sheet}")
                caches = _read_caches(values, value_parts[sheet])
                wanted = {coordinate for name, coordinate in expected if name == sheet}
                extras = set(caches) - wanted
                if wanted - set(caches) or not _unchanged_error_literals(
                    source,
                    part,
                    sheet,
                    actual,
                    caches,
                    extras,
                ):
                    raise SpreadsheetEngineError(f"重算副本公式数量变化：{sheet}")
                patched: set[str] = set()

                def replace(
                    match: re.Match[bytes],
                    wanted: set[str] = wanted,
                    caches: dict[str, tuple[str, str]] = caches,
                    patched: set[str] = patched,
                ) -> bytes:
                    header = match.group(1)
                    coordinate = match.group(2)
                    body = match.group(3)
                    closing = match.group(4)
                    address = coordinate.decode("ascii")
                    if address not in wanted:
                        return match[0]
                    kind, text = caches[address]
                    header = _TYPE.sub(b"", header)
                    if kind != "n":
                        header = header[:-1] + f' t="{kind}">'.encode("ascii")
                    body = _VALUE.sub(b"", body)
                    cache = ET.Element("v")
                    cache.text = text
                    patched.add(address)
                    return cast(
                        bytes,
                        header + body + ET.tostring(cache, encoding="utf-8") + closing,
                    )

                content = _CELL.sub(replace, source.read(part))
                if patched != wanted:
                    raise SpreadsheetEngineError(f"未完整回填公式缓存：{sheet}")
                changes[part] = content
                count += len(patched)
            with ZipFile(temporary, "w") as target:
                for member in source.infolist():
                    target.writestr(member, changes.get(member.filename, source.read(member)))
        if validate_formula_caches(temporary) != count:
            raise SpreadsheetEngineError("回填后的公式缓存总数不一致")
        if _formula_map(temporary) != expected:
            raise SpreadsheetEngineError("回填缓存改变了原始公式")
        os.replace(temporary, original)
        return count
    finally:
        temporary.unlink(missing_ok=True)
