"""Nespresso registration review. Only the server reads the confirmed workbook."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from defusedxml.ElementTree import iterparse
from openpyxl.utils.cell import range_boundaries

from .brand_engines import MAX_BYTES, _run
from .tools.nespresso.workbook import read_workbook

ENGINE = Path(__file__).with_name("tools") / "nespresso" / "run.mjs"


def _check_sheet_size(archive):
    # openpyxl materialises merged ranges before the workbook is returned.
    budget = 2_000_000
    for path in archive.namelist():
        if not path.startswith("xl/worksheets/") or not path.endswith(".xml"):
            continue
        height = width = 0
        with archive.open(path) as stream:
            for _, node in iterparse(stream):
                kind = node.tag.rsplit("}", 1)[-1]
                if kind == "mergeCell":
                    x, y, right, bottom = range_boundaries(node.attrib["ref"])
                    budget -= (right - x + 1) * (bottom - y + 1)
                    height, width = max(height, bottom), max(width, right)
                elif kind == "c" and "r" in node.attrib:
                    x, y, _, _ = range_boundaries(node.attrib["r"])
                    height, width = max(height, y), max(width, x)
                node.clear()
                if height * width > budget:
                    raise ValueError("报名表有效区域或合并单元格过大，请拆分后再试。")
        budget -= height * width


def _read(raw, options):
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_BYTES:
        raise ValueError("请上传不超过 10 MiB 的报名价表。")
    try:
        with ZipFile(BytesIO(raw)) as archive:
            if len(archive.infolist()) > 2000 or sum(x.file_size for x in archive.infolist()) > 64 * 1024**2:
                raise ValueError("报名价表解压后过大，请拆分工作簿。")
            _check_sheet_size(archive)
        return read_workbook(raw, options)
    except (BadZipFile, KeyError, OSError) as exc:
        raise ValueError("无法读取报名价表，请检查 Excel 文件。") from exc


def inspect_nespresso(raw, *, sheet=None, header_row=1):
    options = {"mode": "inspect"} if sheet is None else {
        "mode": "preview", "sheet": sheet, "headerRow": header_row,
    }
    return {"sha256": sha256(raw).hexdigest(), **_read(raw, options)}


def review_nespresso(raw, *, source_sha256, mapping, capture, overrides=None):
    """Compute line results only. Caller supplies the frozen source and scoped raw capture."""
    if sha256(raw).hexdigest() != source_sha256:
        raise ValueError("报名价表已变化，请重新核对列对应关系。")
    if not isinstance(mapping, dict) or not isinstance(capture, dict):
        raise ValueError("请确认原表列和采集范围。")
    if capture.get("collection_complete") is not True or capture.get("channel") != "淘宝直播":
        raise ValueError("需要完整的淘宝直播报名记录，其他频道不能合并核价。")
    rows = _read(raw, {**mapping, "mode": "mapped"})["rows"]
    if not rows:
        raise ValueError("当前工作表没有可核价的商品，请检查表头和列。")
    return _run(["node", str(ENGINE)], {
        "source": rows, "records": capture.get("records"),
        "overrides": {} if overrides is None else overrides,
    })
