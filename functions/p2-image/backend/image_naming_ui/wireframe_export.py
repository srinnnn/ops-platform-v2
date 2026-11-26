"""Free canvas export with independent image anchors and master product rows."""
from contextlib import closing
from datetime import datetime
import io
import json
import math
from pathlib import Path
import shutil
import sqlite3
import tempfile

from PIL import Image, ImageOps, ImageDraw, ImageFont
from openpyxl import Workbook
from openpyxl.drawing.image import Image as ExcelImage
from openpyxl.drawing.spreadsheet_drawing import AbsoluteAnchor
from openpyxl.drawing.xdr import XDRPoint2D, XDRPositiveSize2D
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter
from openpyxl.utils.units import pixels_to_EMU
from collage_export import extract_product_rows
from dam_images import require_images

WIDTH, HEIGHT = 1200, 800


def build_wireframe_files(data, database, workbook_path, brand, image_loader=None):
    if "modules" in data:
        from home_wireframe_export import build_home_files
        return build_home_files(data, database, workbook_path, brand, image_loader)
    items = data.get('items')
    if not isinstance(items, list) or not 1 <= len(items) <= 50:
        raise ValueError('请在画布中放入 1 至 50 张图片')
    if not database:
        raise ValueError('当前品牌向量库不存在，请重新检索选图')
    names, geometry = [], []
    for index, item in enumerate(items, 1):
        if not isinstance(item, dict) or not isinstance(item.get('row'), dict):
            raise ValueError('画布图片数据无效')
        name = str(item['row'].get('filename') or item['row'].get('image_filename') or '')
        if not name or Path(name).name != name:
            raise ValueError(f'第 {index} 张图片名称无效')
        coordinates = [item.get(key) for key in ('x','y','w','h')]
        if any(isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v) for v in coordinates):
            raise ValueError('图片位置或尺寸无效')
        x,y,w,h = coordinates
        if x < 0 or y < 0 or w < 1 or h < 1 or x+w > WIDTH+0.01 or y+h > HEIGHT+0.01:
            raise ValueError(f'第 {index} 张图片超出画布边界')
        names.append(name); geometry.append((x,y,w,h))
    with closing(sqlite3.connect(f'file:{Path(database).resolve().as_posix()}?mode=ro',uri=True)) as db:
        indexed = {row[0]:(json.loads(row[1]),row[2]) for row in db.execute('SELECT filename,metadata_json,dam_asset_id FROM images WHERE filename IN ('+','.join('?' for _ in names)+')',names)}
    if any(name not in indexed for name in names):
        raise ValueError('画布包含不在当前品牌向量库中的图片，请重新检索选图')
    bodies = require_images(names, image_loader)
    headers, records, source_sheet = extract_product_rows(workbook_path, [indexed[name][0] for name in names], brand)
    book = Workbook()
    layout = book.active; layout.title='线框布局'; layout.sheet_view.showGridLines=False
    # Twenty-pixel rows and columns produce the same 1200 by 800 logical canvas.
    for index in range(1,61): layout.column_dimensions[get_column_letter(index)].width=2.14
    for index in range(1,41): layout.row_dimensions[index].height=15
    layout.print_area='A1:BH40'; layout.sheet_properties.pageSetUpPr.fitToPage=True
    layout.page_setup.orientation='landscape'; layout.page_setup.paperSize=layout.PAPERSIZE_A3
    layout.page_setup.fitToWidth=1; layout.page_setup.fitToHeight=1
    layout.sheet_view.zoomScale=70
    canvas = Image.new('RGB',(WIDTH*2,HEIGHT*2),'white')
    font = ImageFont.load_default(size=28)
    for index,(name,(x,y,w,h)) in enumerate(zip(names,geometry),1):
        tw,th=max(1,round(w*2)),max(1,round(h*2))
        tile=Image.new('RGBA',(tw,th),(255,255,255,0))
        try:
            with Image.open(io.BytesIO(bodies[name])) as opened:
                image=ImageOps.exif_transpose(opened).convert('RGBA')
                image=ImageOps.contain(image,(tw,th),Image.Resampling.LANCZOS)
                tile.alpha_composite(image,((tw-image.width)//2,(th-image.height)//2))
        except (OSError,Image.DecompressionBombError) as exc:
            raise ValueError(f'第 {index} 张 DAM 图片无法读取：{name}') from exc
        draw=ImageDraw.Draw(tile); text=str(index)
        bounds=draw.textbbox((0,0),text,font=font); badge_w=bounds[2]-bounds[0]+20
        draw.rounded_rectangle((8,8,8+badge_w,46),radius=6,fill=(255,255,255,225))
        draw.text((18,10),text,font=font,fill='#17304b')
        canvas.paste(tile,(round(x*2),round(y*2)),tile)
        stream=io.BytesIO();tile.save(stream,format='PNG');stream.seek(0)
        drawing=ExcelImage(stream)
        drawing.anchor=AbsoluteAnchor(pos=XDRPoint2D(pixels_to_EMU(x),pixels_to_EMU(y)),ext=XDRPositiveSize2D(pixels_to_EMU(w),pixels_to_EMU(h)))
        layout.add_image(drawing)
    sheet=book.create_sheet('商品信息')
    sheet.append(['图片编号','图片文件名','DAM ID','匹配货号','画布X','画布Y','图片宽度','图片高度','大表匹配状态','来源文件','来源工作表','来源行号']+headers)
    for index,(name,coords,(status,lines,values)) in enumerate(zip(names,geometry,records),1):
        meta,asset_id=indexed[name]
        sheet.append([index,name,asset_id,meta.get('product_id',''),*[round(v,2) for v in coords],status,Path(workbook_path).name,source_sheet,lines]+values)
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value,str):cell.data_type='s'
    sheet.freeze_panes='E2';sheet.auto_filter.ref=sheet.dimensions;sheet.row_dimensions[1].height=30
    for cell in sheet[1]:cell.font=Font(bold=True,color='FFFFFF');cell.fill=PatternFill('solid',fgColor='24486B')
    for column in sheet.columns:
        sheet.column_dimensions[column[0].column_letter].width=min(48,max(12,max(len(str(cell.value or '')) for cell in column)+2))
        for cell in column:cell.alignment=Alignment(vertical='top',wrap_text=True)
    png=io.BytesIO();canvas.save(png,format='PNG')
    excel=io.BytesIO();book.save(excel)
    return {'线框画布.png':png.getvalue(),'线框商品信息.xlsx':excel.getvalue()}


def save_wireframe(data,database,workbook_path,brand,image_loader=None):
    destination=str(data.get('output_dir') or '').strip()
    root=Path(destination).expanduser()
    if not destination or not root.is_absolute():raise ValueError('请填写完整的保存文件夹路径')
    root=root.resolve()
    files=build_wireframe_files(data,database,workbook_path,brand,image_loader)
    root.mkdir(parents=True,exist_ok=True)
    staging=Path(tempfile.mkdtemp(prefix='.正在生成_',dir=root))
    try:
        for name,body in files.items():(staging/name).write_bytes(body)
        target=root/('线框_'+brand['code']+'_'+datetime.now().strftime('%Y%m%d_%H%M%S')+'_'+staging.name.rsplit('_',1)[-1])
        staging.rename(target)
    except Exception:
        if staging.resolve().is_relative_to(root) and staging.name.startswith('.正在生成_'):shutil.rmtree(staging)
        raise
    return {'directory':str(target),'files':[str(target/name) for name in files]}
