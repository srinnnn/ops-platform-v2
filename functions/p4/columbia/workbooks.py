"""Inspect untrusted Excel uploads in memory before invoking any rule."""

from hashlib import sha256
from io import BytesIO
import re
from zipfile import ZipFile

from openpyxl import load_workbook

from .domain import STANDARD_LIMIT


def digest(stream):
    return sha256(stream.getbuffer()).hexdigest()


def workbook(name, data):
    if not re.fullmatch(r"[^/\\\x00-\x1f]{1,250}\.xlsx", name, re.I):
        raise ValueError("请上传文件名有效的 .xlsx 工作簿")
    if not 0 < len(data) <= STANDARD_LIMIT:
        raise ValueError("请上传非空且不超过 10 MiB 的工作簿")
    stream = BytesIO(data)
    stream.name = name
    try:
        with ZipFile(stream) as archive:
            members = archive.infolist()
            if (len(members) > 2000 or sum(i.file_size for i in members) > 64 * 1024**2
                    or len(set(archive.namelist())) != len(members)
                    or any(i.flag_bits & 1 for i in members)):
                raise ValueError
            if archive.testzip() is not None:
                raise ValueError
        book = load_workbook(stream, read_only=True, data_only=False, keep_links=False)
        try:
            stream.sheets = [sheet.title for sheet in book.worksheets]
            if not stream.sheets:
                raise ValueError
        finally:
            book.close()
    except Exception as exc:
        raise ValueError("请检查工作簿是否损坏或加密，解压后须不超过 64 MiB 且最多 2000 项") from exc
    return stream
