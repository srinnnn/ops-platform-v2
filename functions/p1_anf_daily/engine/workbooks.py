from pathlib import Path
import re
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile

from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from .domain import ReviewError


def map_headers(headers: tuple) -> dict[str, int]:
    names = [v.strip() if isinstance(v, str) else "" for v in headers]
    mapping = {}
    for field, candidates in {
        "brand": [i for i, v in enumerate(names) if v == "Brand"],
        "flag": [i for i, v in enumerate(names) if re.match(r"^Price Flag(?:-|$)", v)],
        "code": [i for i, v in enumerate(names) if v == "商品编号"],
    }.items():
        if len(candidates) != 1:
            raise ReviewError(f"表头 {field} 必须且只能出现一次（Brand / Price Flag / 商品编号）")
        mapping[field] = candidates[0]
    return mapping


def open_read_only(path: Path):
    try:
        return load_workbook(path, read_only=True, data_only=True, keep_links=False)
    except (BadZipFile, InvalidFileException, ParseError, OSError, KeyError, ValueError) as exc:
        raise ReviewError("无法读取 XLSX 工作簿，请确认文件格式及完整性") from exc
