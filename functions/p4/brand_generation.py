"""已冻结上架前任务的可选生成预览；不写入任务或复核结论。"""
from base64 import b64encode
from hashlib import sha256
from io import BytesIO

from fastapi import HTTPException, Request
from openpyxl import Workbook

from .brand_engines import generate_rapido_products
from .file_archive import MAX_FILE_BYTES


def processed_workbook(generated, frozen, files):
    book = Workbook()
    book.remove(book.active)
    try:
        def append_rows(name, rows):
            sheet = book.create_sheet(name)
            for values in rows:
                # 原函数返回的是数据；以文本保留公式形状的来源值，导出不执行公式。
                sheet.append(values)
                for cell in sheet[sheet.max_row]:
                    if isinstance(cell.value, str):
                        cell.data_type = 's'
        for sheet in generated['sheets']:
            append_rows(sheet['name'], sheet['rows'])
        source = frozen['files']['original']['name']
        append_rows('待确认明细', [['来源文件','来源工作表','来源行','商品编码','待确认字段','依据'],
            *[[source, row['sheet'], row['row'], row['sku'], row['field'], row['reason']] for row in generated['issues']]])
        append_rows('生成依据', [['输入文件',source], ['规则来源','任务已冻结规则'],
            ['规则文件',frozen['files']['rules']['name']], ['规则 SHA256',sha256(files['rules']).hexdigest()],
            ['尺码体系',generated['sizeMode']]])
        output = BytesIO()
        book.save(output)
        content = output.getvalue()
        if len(content) > MAX_FILE_BYTES:
            raise HTTPException(413, 'FILE_SIZE_LIMIT')
        return {'name':'自动生成商品信息.xlsx', 'base64':b64encode(content).decode('ascii')}
    finally:
        book.close()


def install_generation_routes(app):
    @app.post('/api/p4/v1/rapido/tasks/{tid}/generate-products')
    def generate_products(request: Request, tid: str, body: dict):
        reviews = app.state.brand_reviews
        task = reviews.owned(request, tid, 'rapido')
        reviews.ws.owned(request, tid, 'file.download')
        if task['operation'] != 'listing_before':
            raise HTTPException(409, 'LISTING_BEFORE_TASK_REQUIRED')
        if set(body) != {'standard_sha256'}:
            raise HTTPException(422, 'INVALID_GENERATION_REQUEST')
        if body['standard_sha256'] != task['standard_sha256']:
            raise HTTPException(409, 'STANDARD_MISMATCH')
        frozen, files = reviews.load(task)
        if 'original' not in files:
            raise HTTPException(422, 'GENERATION_ORIGINAL_REQUIRED')
        try:
            generated = generate_rapido_products({key:files[key] for key in ('original','rules')}, frozen['parameters'])
        except ValueError as exc:
            raise HTTPException(422, 'GENERATION_INPUT_INVALID') from exc
        return {'task_id':tid, 'standard_sha256':task['standard_sha256'], 'generated':generated,
                'processed':processed_workbook(generated, frozen, files)}
