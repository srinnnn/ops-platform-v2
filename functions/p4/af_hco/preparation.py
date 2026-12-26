"""Workbook requests, transient previews and binding to the original bytes."""
from dataclasses import asdict
from datetime import datetime
from hashlib import sha256
from typing import Annotated, Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel, Field, field_validator
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..core_files import digest
from .domain import ReviewError, compare_stage_products
from .periods import preview_periods
from .workbooks import (
    AF_HCO_SOURCE_FILE_BYTES, ColumnFilter, SheetFilter, inspect_workbook,
    read_filter_values, read_selected_sheets,
)

ActivityID = Annotated[str, Field(pattern=r'^P[0-9]+$', max_length=80)]
TaskID = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,128}$')]
Fingerprint = Annotated[str, Field(pattern=r'^[a-f0-9]{64}$')]
Header = Annotated[int, Field(ge=1, le=1048576)]
FORM_LIMIT = AF_HCO_SOURCE_FILE_BYTES + 131072


class Model(BaseModel, strict=True, extra='forbid'):
    pass


class Column(Model):
    column_index: int = Field(ge=0)
    values: list[str] = Field(min_length=1, max_length=20000)


class Sheet(Model):
    sheet_name: str = Field(min_length=1)
    price_flags: list[str] = Field(default_factory=lambda: ['RL'])
    columns: list[Column] = Field(default_factory=list, max_length=30)

    def config(self):
        return SheetFilter(self.sheet_name, tuple(self.price_flags), tuple(
            ColumnFilter(c.column_index, tuple(c.values)) for c in self.columns
        ))


class FilterValues(Sheet):
    column_index: int = Field(ge=0)
    price_flags: list[str] = Field(default_factory=list)


class Selection(Model):
    sheets: list[str] = Field(min_length=1, max_length=255)
    baseline_sheet: str | None = Field(default=None, min_length=1)
    filters: list[Sheet] = Field(default_factory=list)


class Plan(Selection):
    activity_id: ActivityID
    product_source: Literal['PAGE', 'DATA_QUERY'] = 'DATA_QUERY'


class Freeze(Model):
    parameters: Plan
    preview_sha256: Fingerprint
    execution_device: Literal['browser'] = 'browser'
    header_row: Header | None = None
    dispatch_issued_at: str | None = None
    scheduled_for: str | None = None

    @field_validator('dispatch_issued_at', 'scheduled_for')
    @classmethod
    def validate_timestamp(cls, value):
        if value is not None:
            datetime.fromisoformat(value)
        # Core compares issued_at verbatim, including offset and fractional seconds.
        return value


class StoredWorkbook(Model):
    preparation_id: TaskID
    selection: dict
    header_row: Header | None = None


async def limited_stream(request, limit):
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise HTTPException(413, 'REQUEST_TOO_LARGE')
        yield chunk


async def read_json(request, model, limit=131072):
    raw = bytearray()
    async for chunk in limited_stream(request, limit):
        raw.extend(chunk)
    return model.model_validate_json(raw)


async def read_form(request: Request):
    if request.headers.get('content-type', '').split(';')[0] != 'multipart/form-data':
        raise HTTPException(422, 'INVALID_WORKBOOK_FORM')
    parser = MultiPartParser(request.headers, limited_stream(request, FORM_LIMIT),
                             max_files=1, max_fields=2, max_part_size=131072)
    # Never spill the workbook to a temporary file, including the large previews.
    parser.spool_max_size = FORM_LIMIT
    try:
        form = await parser.parse()
    except (MultiPartException, ValueError, LookupError) as exc:
        raise HTTPException(422, 'INVALID_WORKBOOK_FORM') from exc
    try:
        file = form.get('file')
        if (not isinstance(file, UploadFile) or len(form.multi_items()) != len(form)
                or set(form) - {'selection', 'file', 'header_row'}):
            raise HTTPException(422, 'INVALID_WORKBOOK_FORM')
        name = file.filename or ''
        if (not name.lower().endswith('.xlsx') or len(name) > 180
                or any(c in name for c in '/\\') or any(ord(c) < 32 for c in name)):
            raise HTTPException(422, 'INVALID_ARTIFACT_NAME')
        if file.size > AF_HCO_SOURCE_FILE_BYTES:
            raise HTTPException(413, 'FILE_SIZE_LIMIT')
        header = form.get('header_row')
        if header is not None and (not header.isdecimal() or len(header) > 7):
            raise HTTPException(422, 'INVALID_HEADER_ROW')
        return await file.read(), name, form.get('selection', '{}'), int(header) if header else None
    finally:
        await form.close()


def parse_selection(operation, raw):
    model = {'inspect': Model, 'values': FilterValues, 'preview': Selection}[operation]
    return model.model_validate_json(raw) if isinstance(raw, str) else model.model_validate(raw)


def parse_rows(data, brand, selection, header):
    baseline = selection.baseline_sheet
    if baseline in selection.sheets:
        raise ReviewError('累计基准必须为另一个工作表')
    names = selection.sheets + ([baseline] if baseline else [])
    rows = read_selected_sheets(data, names, brand, selection.sheets if baseline else None,
                                tuple(rule.config() for rule in selection.filters), header_row=header)
    if baseline:
        for row in rows[:-1]:
            compare_stage_products(row.sheet_name, baseline, rows[-1].codes, row.codes, row.new_codes, [])
    return rows


def preview_hash(scope, owner, fingerprint, selection, header, rows):
    return digest(dict(scope=scope, employee_id=owner, standard_sha256=fingerprint,
                       selection=selection.model_dump(), header_row=header,
                       parsed=[asdict(row) for row in rows]))


def prepare(scope, owner, data, name, operation, selection, header):
    brand = scope['brand']
    fingerprint = sha256(data).hexdigest()
    result = dict(scope=scope, standard_sha256=fingerprint, file_name=name, file_size=len(data))
    if header is not None:
        result['header_row'] = header
    if operation == 'inspect':
        result['sheets'] = inspect_workbook(data, brand=brand, header_row=header)
    elif operation == 'values':
        result.update(read_filter_values(data, selection.sheet_name, selection.column_index,
                                         brand, selection.config(), header_row=header))
    else:
        rows = parse_rows(data, brand, selection, header)
        result['preview_sha256'] = preview_hash(scope, owner, fingerprint, selection, header, rows)
        result['additive_checked'] = bool(selection.baseline_sheet)
        result['sheets'] = [
            dict(sheet_name=row.sheet_name, data_rows=row.data_rows, brand_rows=row.brand_rows,
                 periods=preview_periods(row), matched_rows=len(row.codes), unique_count=len(set(row.codes)),
                 price_flags=row.price_flags, applied_filters=row.applied_filters,
                 is_baseline=row.sheet_name == selection.baseline_sheet)
            for row in rows
        ]
    return result
