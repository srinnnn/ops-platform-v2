"""Bounded, memory-only XLSX inputs for one daily report."""

from contextlib import contextmanager
from dataclasses import dataclass
from functools import cached_property
from hashlib import sha256
from io import BytesIO
from zipfile import BadZipFile, ZipFile

from fastapi import HTTPException, Request
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ...file_archive import MAX_FILE_BYTES
from ..domain import ReviewError
from ..preparation import limited_stream
from ..workbooks import AF_HCO_SOURCE_EXPANDED_BYTES, WorkbookTooLarge, _open
from .contract import MAX_FILES, ReportInput
from .domain import store_for_brand

FORM_LIMIT = 32 << 20


@dataclass(frozen=True)
class Workbook:
    name: str
    data: bytes

    @cached_property
    def sha256(self):
        return sha256(self.data).hexdigest()

    @contextmanager
    def rows(self, sheet_name):
        with _open(self.data) as book:
            if sheet_name not in book.sheetnames:
                raise ReviewError(f"找不到工作表“{sheet_name}”，请核对表名")
            sheet = book[sheet_name]
            if not hasattr(sheet, "iter_rows"):
                raise ReviewError("请选用数据工作表")
            # Ignore declared dimensions, which can hide rows or demand huge padding.
            sheet.reset_dimensions()
            rows = sheet.iter_rows(values_only=True)
            try:
                yield rows
            finally:
                rows.close()


def check_expansion(files):
    total = 0
    for source in files.values():
        try:
            with ZipFile(BytesIO(source.data)) as archive:
                entries = archive.infolist()
        except (BadZipFile, ValueError, OSError):
            # The period reader reports corrupt XLSX as FAILED or PARTIAL.
            continue
        total += sum(item.file_size for item in entries)
        if (len(entries) > 2000 or total > AF_HCO_SOURCE_EXPANDED_BYTES
                or any(item.file_size > 500 * max(1, item.compress_size) for item in entries)):
            raise WorkbookTooLarge("工作簿解压后过大，请删除无关工作表后上传。")


async def read_upload(request: Request, brand: str):
    if request.headers.get("content-type", "").split(";")[0] != "multipart/form-data":
        raise HTTPException(422, "INVALID_WORKBOOK_FORM")
    parser = MultiPartParser(request.headers, limited_stream(request, FORM_LIMIT),
                             max_files=MAX_FILES, max_fields=1, max_part_size=131072)
    parser.spool_max_size = FORM_LIMIT
    try:
        form = await parser.parse()
    except (MultiPartException, ValueError, LookupError) as exc:
        raise ReviewError("请检查上传内容，每次最多提交 20 个文件。") from exc
    try:
        raw = form.get("manifest")
        if not isinstance(raw, str) or len(form.multi_items()) != len(form):
            raise ReviewError("请核对上传清单，文件标识不能重复。")
        try:
            inputs = ReportInput.model_validate_json(raw)
        except ValidationError as exc:
            reason = exc.errors(include_input=False)[0].get("ctx", {}).get("error")
            raise ReviewError(str(reason or "请核对报数日期、退款导出时间和文件选择。")) from exc
        if inputs.confirmed_store != store_for_brand(brand):
            raise ReviewError("店铺与当前品牌不一致，请重新确认。")
        slots = inputs.file_slots()
        if set(form) != {"manifest", *slots}:
            raise ReviewError("上传文件和清单不一致，请重新选择原表。")
        files = {}
        for slot in sorted(slots):
            upload = form[slot]
            if not isinstance(upload, UploadFile):
                raise ReviewError("请上传 XLSX 原表。")
            name = upload.filename or ""
            if (not name.lower().endswith(".xlsx") or len(name) > 180
                    or any(c in "/\\:" or ord(c) < 32 for c in name) or not upload.size):
                raise ReviewError("请上传非空的 .xlsx 原表，文件名不能包含路径。")
            if upload.size > MAX_FILE_BYTES:
                raise WorkbookTooLarge("单个文件不能超过 10 MiB，请拆分后上传。")
            files[slot] = Workbook(name, await upload.read())
        await run_in_threadpool(check_expansion, files)
        return inputs, files
    finally:
        await form.close()
