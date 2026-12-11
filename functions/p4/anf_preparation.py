"""Stateless, authorized AF/HCO source workbook preparation."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from .file_archive import MAX_FILE_BYTES
from .platform import digest
from .stop_proof import strict_json
from .tools.anf.anf.domain import ReviewError, compare_stage_products
from .tools.anf.anf.workbooks import (
    ColumnFilter, SheetFilter, inspect_workbook, read_filter_values, read_selected_sheets,
)


class Inspection(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


def register_anf_preparation(app, workspace, Sheet):
    # Reuse the existing request model to keep filter column semantics identical.
    class FilterValues(Sheet):
        column_index: int = Field(ge=0)

    class Preview(BaseModel):
        model_config = ConfigDict(extra='forbid', strict=True)
        sheets: list[str] = Field(min_length=1, max_length=255)
        baseline_sheet: str | None = None
        filters: list[Sheet] = Field(default_factory=list)

    def scope_for(request, brand_id, application_id, shop_id):
        identities = [workspace.employee(request, brand_id, application_id, shop_id, 'anf', action)
                      for action in ('view', 'execute', 'file.upload')]
        if len(set(identities)) != 1:
            raise HTTPException(403, 'PERMISSION_DENIED')
        row = workspace.scopes[(brand_id, application_id, shop_id)]
        return identities[0], dict(brand_id=brand_id, application_id=application_id,
                                   shop_id=shop_id, brand=row['brand'])

    def query_scope(request, *, lookup=False):
        names = {'brand_id', 'application_id', 'shop_id'}
        if lookup:
            names.add('idempotency_key')
        if len(request.query_params.multi_items()) != len(names) or set(request.query_params) != names:
            raise HTTPException(422, 'INVALID_WORKBOOK_SCOPE')
        if any(not request.query_params[name] or len(request.query_params[name]) > 160 for name in names):
            raise HTTPException(422, 'INVALID_WORKBOOK_SCOPE')
        return scope_for(request, *(request.query_params[name] for name in ('brand_id', 'application_id', 'shop_id')))

    def filter_config(item):
        return SheetFilter(item.sheet_name, tuple(item.price_flags), tuple(
            ColumnFilter(rule.column_index, tuple(rule.values)) for rule in item.columns
        ))

    async def upload(request, operation):
        _, scope = await run_in_threadpool(query_scope, request)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > MAX_FILE_BYTES + 65536:
                raise HTTPException(413, 'FILE_SIZE_LIMIT')
            raw.extend(chunk)
        sent = False
        async def receive():
            nonlocal sent
            if sent:
                return {'type': 'http.disconnect'}
            sent = True
            return {'type': 'http.request', 'body': bytes(raw), 'more_body': False}
        multipart = Request(request.scope, receive=receive)
        async with multipart.form(max_files=1, max_fields=1) as form:
            if len(form.multi_items()) != 2 or set(form.keys()) != {'selection', 'file'}:
                raise HTTPException(422, 'INVALID_WORKBOOK_FORM')
            file, selection = form['file'], form['selection']
            if not isinstance(file, UploadFile) or not isinstance(selection, str) or len(selection) > 65536:
                raise HTTPException(422, 'INVALID_WORKBOOK_FORM')
            name = file.filename or ''
            if not name.lower().endswith('.xlsx') or len(name) > 180 or any(c in name for c in '/\\') or any(ord(c) < 32 for c in name):
                raise HTTPException(422, 'INVALID_ARTIFACT_NAME')
            data = await file.read(MAX_FILE_BYTES + 1)
            if len(data) > MAX_FILE_BYTES:
                raise HTTPException(413, 'FILE_SIZE_LIMIT')
            if not data:
                raise HTTPException(422, 'EMPTY_ARTIFACT')
            try:
                selected = {'inspect': Inspection, 'values': FilterValues, 'preview': Preview}[operation].model_validate(strict_json(selection))
            except (ValueError, TypeError, ValidationError, RecursionError):
                raise HTTPException(422, 'INVALID_WORKBOOK_SELECTION') from None
            return await run_in_threadpool(prepare, data, name, scope, selected, operation)

    def read_preparation(path, data, name, scope, selection, operation):
        result = dict(scope=scope, standard_sha256=sha256(data).hexdigest(), file_name=name, file_size=len(data))
        if operation == 'inspect':
            sheets = inspect_workbook(path)
            for sheet in sheets:
                sheet.setdefault('headers', [])
                sheet.setdefault('estimated_rows', None)
                sheet['price_flag_options'] = []
                if sheet['valid']:
                    flags = read_filter_values(path, sheet['name'], sheet['fields']['flag'], scope['brand'])
                    sheet['price_flag_options'] = [dict(value=item['key'][2:], count=item['count'])
                        for item in flags['values'] if item['key'].startswith('s:') and item['key'][2:]]
            result['sheets'] = sheets
        elif operation == 'values':
            result.update(read_filter_values(path, selection.sheet_name, selection.column_index,
                                             scope['brand'], filter_config(selection)))
        else:
            baseline = selection.baseline_sheet
            if baseline in selection.sheets:
                raise ReviewError('累计基准必须为另一个工作表')
            configs = tuple(filter_config(item) for item in selection.filters)
            names = selection.sheets + ([baseline] if baseline else [])
            parsed = read_selected_sheets(path, names, scope['brand'],
                                          selection.sheets if baseline else None, configs)
            if baseline:
                for row in parsed[:-1]:
                    compare_stage_products(row.sheet_name, parsed[-1].sheet_name, parsed[-1].codes,
                                           row.codes, row.new_codes, [])
            result['sheets'] = [dict(sheet_name=row.sheet_name, data_rows=row.data_rows,
                matched_rows=len(row.codes), unique_count=len(set(row.codes)), price_flags=row.price_flags,
                applied_filters=row.applied_filters, is_baseline=row.sheet_name == baseline) for row in parsed]
            result['additive_checked'] = bool(baseline)
        return result

    def prepare(data, name, scope, selection, operation):
        failure = None
        try:
            with TemporaryDirectory(prefix='ops-p4-anf-preview-') as folder:
                path = Path(folder) / 'source.xlsx'
                path.write_bytes(data)
                try:
                    result = read_preparation(path, data, name, scope, selection, operation)
                except ReviewError as error:
                    # Release parser traceback/ZIP readers before Windows removes the source.
                    failure = str(error)
            if failure is not None:
                raise HTTPException(422, dict(code='INVALID_WORKBOOK', message=failure))
            return result
        except OSError:
            raise HTTPException(503, 'WORKBOOK_PREPARATION_UNAVAILABLE') from None

    @app.post('/api/p4/v1/anf/workbook-inspections')
    async def inspections(request: Request):
        return await upload(request, 'inspect')

    @app.post('/api/p4/v1/anf/workbook-filter-values')
    async def values(request: Request):
        return await upload(request, 'values')

    @app.post('/api/p4/v1/anf/workbook-previews')
    async def previews(request: Request):
        return await upload(request, 'preview')

    @app.get('/api/p4/v1/anf/task-preparations')
    def task_preparations(request: Request):
        owner, scope = query_scope(request, lookup=True)
        brand_id, application_id, shop_id = (scope[name] for name in ('brand_id', 'application_id', 'shop_id'))
        idempotency_key = request.query_params['idempotency_key']
        task = workspace.state.find(owner, digest([brand_id, application_id, shop_id, idempotency_key]), (brand_id, application_id))
        if task is not None and (task['shop_id'] != shop_id or task['employee_id'] != owner):
            raise HTTPException(404, 'TASK_NOT_FOUND')
        return dict(status='FOUND' if task else 'NOT_FOUND', scope=scope, task=workspace.detail(request,task['task_id']) if task else None)
