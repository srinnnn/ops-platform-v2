"""Export selected indexed images in a configurable grid with product information."""
from contextlib import closing
import io
import json
import sqlite3
import re
import zipfile
from pathlib import Path
from datetime import datetime
import tempfile
import shutil
from PIL import Image, ImageOps
from dam_images import require_images
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill, Alignment


def extract_product_rows(workbook_path, metadata, brand):
    """Read current source values; never borrow a related model or another brand."""
    if not workbook_path or not Path(workbook_path).is_file():
        raise ValueError('商品大表不存在，请先配置或导入当前品牌大表')
    book = load_workbook(workbook_path, read_only=True, data_only=True)
    normalize = lambda value: '' if value is None else str(value).strip().upper()
    skus = [normalize(item.get('product_id')) for item in metadata]
    accepted = {normalize(brand.get('code')), normalize(brand.get('name')), *map(normalize, brand.get('aliases', []))}
    try:
        sheet = book['图片命名规则表'] if '图片命名规则表' in book.sheetnames else book.active
        iterator = sheet.iter_rows(values_only=True)
        raw_headers = [str(value).strip() if value is not None else '' for value in next(iterator, ())]
        columns = [index for index, name in enumerate(raw_headers) if name]
        headers = [raw_headers[index] for index in columns]
        if len(set(headers)) != len(headers):
            raise ValueError('商品大表存在重复列名，请先整理表头')
        sku_column = next((headers.index(name) for name in ['货号', 'SKU编码', 'SKU', '商品编码'] if name in headers), None)
        if sku_column is None:
            raise ValueError('商品大表缺少货号或 SKU 列')
        brand_column = next((headers.index(name) for name in ['品牌码', '品牌', 'brand', 'Brand'] if name in headers), None)
        product_column = headers.index('产品ID') if '产品ID' in headers else None
        matches = {sku: [] for sku in skus if sku}
        for line, cells in enumerate(iterator, 2):
            values = [cells[index] if index < len(cells) else None for index in columns]
            sku = normalize(values[sku_column])
            if sku not in matches: continue
            if brand_column is not None:
                row_brand = re.sub(r'^\d+[:：]\s*', '', normalize(values[brand_column]))
                if row_brand not in accepted: continue
            matches[sku].append((line, values))
        result = []
        for sku, item in zip(skus, metadata):
            candidates = matches.get(sku, [])
            if len(candidates) > 1 and product_column is not None and item.get('excel_product_id'):
                exact = [row for row in candidates if normalize(row[1][product_column]) == normalize(item['excel_product_id'])]
                if exact: candidates = exact
            distinct = {json.dumps(row[1], ensure_ascii=False, default=str) for row in candidates}
            if not candidates: result.append(('未匹配到大表货号', '', [None]*len(headers)))
            elif len(distinct) > 1: result.append(('同货号有多条不同记录，需核对', ','.join(str(row[0]) for row in candidates), [None]*len(headers)))
            else: result.append(('已匹配', ','.join(str(row[0]) for row in candidates), candidates[0][1]))
        return headers, result, sheet.title
    finally:
        book.close()


def build_collage_files(data, database, workbook_path=None, brand=None, image_loader=None):
    grid_rows, grid_cols = data.get('rows', 3), data.get('columns', 3)
    if (type(grid_rows) is not int or type(grid_cols) is not int or
            (grid_rows, grid_cols) not in {(2,2),(2,3),(3,2),(3,3)}):
        raise ValueError('请选择支持的拼图行数和列数')
    count = grid_rows * grid_cols
    images = data.get('images')
    if not isinstance(images, list) or len(images) != count or not all(isinstance(row, dict) for row in images):
        raise ValueError(f'请放入 {count} 张图片后再保存')
    if database is None:
        raise ValueError('当前品牌向量库不存在，请重新选择图片')
    names = [str(row.get('filename') or row.get('image_filename') or '') for row in images]
    if len(set(names)) != count:
        raise ValueError(f'请使用 {count} 张不同的图片')
    with closing(sqlite3.connect(f'file:{Path(database).resolve().as_posix()}?mode=ro', uri=True)) as connection:
        indexed = {row[0]: (json.loads(row[1]), row[2]) for row in connection.execute('SELECT filename,metadata_json,dam_asset_id FROM images WHERE filename IN (' + ','.join('?'*count) + ')', names)}
        valid = set(indexed)
    bodies = require_images(names, image_loader)
    canvas = Image.new('RGB', (grid_cols * 800, grid_rows * 800), 'white')
    for index, name in enumerate(names):
        if not name or Path(name).name != name or name not in valid:
            raise ValueError(f'第 {index+1} 张图片不在当前品牌向量库，请重新检索选图')
        try:
            with Image.open(io.BytesIO(bodies[name])) as image:
                image = ImageOps.exif_transpose(image).convert('RGBA')
                image.thumbnail((784, 784), Image.Resampling.LANCZOS)
                x = index % grid_cols * 800 + (800-image.width)//2
                y = index // grid_cols * 800 + (800-image.height)//2
                canvas.paste(image, (x,y), image)
        except (OSError, Image.DecompressionBombError) as exc:
            raise ValueError(f'第 {index+1} 张 DAM 图片不可读：{name}') from exc
    headers, product_rows, source_sheet = extract_product_rows(workbook_path, [indexed[name][0] for name in names], brand or {})
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = '拼图图片信息'
    sheet.append(['位置编号','拼图行','拼图列','图片文件名','DAM ID','匹配货号','大表匹配状态','来源文件','来源工作表','来源行号'] + headers)
    for index, row in enumerate(images):
        metadata, asset_id = indexed[names[index]]
        match_status, source_line, product_values = product_rows[index]
        values = [index+1,index//grid_cols+1,index%grid_cols+1,names[index],asset_id,metadata.get('product_id',''),match_status,Path(workbook_path).name,source_sheet,source_line] + product_values
        sheet.append(values)
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value,str): cell.data_type='s'
    sheet.freeze_panes='D2'
    sheet.auto_filter.ref=sheet.dimensions
    sheet.row_dimensions[1].height=30
    for cell in sheet[1]:
        cell.font=Font(bold=True,color='FFFFFF')
        cell.fill=PatternFill('solid',fgColor='24486B')
    for column in sheet.columns:
        sheet.column_dimensions[column[0].column_letter].width=min(48,max(12,max(len(str(cell.value or '')) for cell in column)+2))
        for cell in column: cell.alignment=Alignment(vertical='top',wrap_text=True)
    png=io.BytesIO(); canvas.save(png,format='PNG')
    excel=io.BytesIO(); workbook.save(excel)
    filename = '九宫格拼图.png' if (grid_rows, grid_cols) == (3,3) else f'拼图_{grid_rows}行{grid_cols}列.png'
    return {filename: png.getvalue(), '图片信息.xlsx': excel.getvalue()}


def export_collage(data, database, workbook_path=None, brand=None, image_loader=None):
    files = build_collage_files(data, database, workbook_path, brand, image_loader)
    output=io.BytesIO()
    with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
        for name, body in files.items(): archive.writestr(name, body)
    return output.getvalue()


def save_collage(data, database, workbook_path=None, brand=None, image_loader=None):
    destination = str(data.get('output_dir') or '').strip()
    root = Path(destination).expanduser()
    if not destination or not root.is_absolute():
        raise ValueError('请填写完整的保存文件夹路径，例如 D:\\dam\\拼图导出')
    root = root.resolve()
    files = build_collage_files(data, database, workbook_path, brand, image_loader)
    root.mkdir(parents=True, exist_ok=True)
    prefix = '拼图_' + str((brand or {}).get('code', '')) + '_' + datetime.now().strftime('%Y%m%d_%H%M%S') + '_'
    staging = Path(tempfile.mkdtemp(prefix='.正在生成_', dir=root))
    try:
        for name, body in files.items():
            (staging / name).write_bytes(body)
        # The random suffix makes each export distinct even within one second.
        target = root / (prefix + staging.name.rsplit('_', 1)[-1])
        staging.rename(target)
    except Exception:
        if staging.resolve().is_relative_to(root) and staging.name.startswith('.正在生成_'):
            shutil.rmtree(staging)
        raise
    return {'directory': str(target), 'files': [str(target / name) for name in files]}

