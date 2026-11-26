"""Export modular home-page wireframes with native editable Excel text."""
from contextlib import closing
import io
import os
import json
import math
from pathlib import Path
import re
import sqlite3
from PIL import Image, ImageOps, ImageDraw, ImageFont
from openpyxl import Workbook
from openpyxl.drawing.image import Image as ExcelImage
from openpyxl.drawing.spreadsheet_drawing import OneCellAnchor, AnchorMarker
from openpyxl.drawing.xdr import XDRPoint2D, XDRPositiveSize2D
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter
from openpyxl.utils.units import pixels_to_EMU
from collage_export import extract_product_rows
from dam_images import require_images

TYPES={'hero':(400,1),'grid2':(400,2),'grid3':(400,3),'grid4':(400,4),'title':(100,0),'story':(300,1)}
WIDTH=720


def geometry(module):
    height=module['height'];count=len(module['slots'])
    if not count:return []
    if module['type']=='story':return [(24,108,320,height-140)]
    width=(672-(count-1)*16)/count
    return [(24+i*(width+16),108,width,height-286) for i in range(count)]


def validated_modules(data):
    raw=data.get('modules')
    if not isinstance(raw,list) or not 1<=len(raw)<=20:raise ValueError('请添加 1 至 20 个首页楼层')
    modules=[]
    for item in raw:
        if not isinstance(item,dict) or item.get('type') not in TYPES:raise ValueError('楼层类型无效')
        minimum,count=TYPES[item['type']];height=item.get('height')
        if isinstance(height,bool) or not isinstance(height,(int,float)) or not math.isfinite(height) or height%10 or not minimum<=height<=1000:raise ValueError('楼层高度无效，请使用范围内的整十像素')
        slots=item.get('slots')
        if not isinstance(slots,list) or len(slots)!=count:raise ValueError('楼层图片占位数量不匹配')
        background=item.get('background','#ffffff')
        if not isinstance(background,str) or not re.fullmatch(r'#[0-9a-fA-F]{6}',background):raise ValueError('楼层背景颜色无效')
        module={'type':item['type'],'height':int(height),'background':background,'slots':[]}
        for field in ['title','subtitle','body']:
            value=item.get(field,'')
            if not isinstance(value,str) or len(value)>(5000 if field=='body' else 500):raise ValueError('楼层文案过长或格式无效')
            module[field]=value
        for slot in slots:
            if not isinstance(slot,dict):raise ValueError('图片占位数据无效')
            clean={}
            for field in ['name','price','button','note']:
                value=slot.get(field,'')
                if not isinstance(value,str) or len(value)>500:raise ValueError('商品文案过长或格式无效')
                clean[field]=value
            row=slot.get('row')
            name=''
            if row is not None:
                if not isinstance(row,dict):raise ValueError('图片数据无效')
                name=str(row.get('filename') or row.get('image_filename') or '')
                if not name or Path(name).name!=name:raise ValueError('图片文件名无效')
            clean['filename']=name;module['slots'].append(clean)
        modules.append(module)
    if sum(m['height'] for m in modules)>12000:raise ValueError('首页线框总高度不能超过 12000 像素')
    return modules


def build_home_files(data,database,workbook_path,brand,image_loader=None):
    modules=validated_modules(data)
    names=[slot['filename'] for module in modules for slot in module['slots'] if slot['filename']]
    indexed={}
    if names:
        if not database:raise ValueError('当前品牌向量库不存在，请重新检索选图')
        with closing(sqlite3.connect(f'file:{Path(database).resolve().as_posix()}?mode=ro',uri=True)) as db:
            indexed={row[0]:(json.loads(row[1]),row[2]) for row in db.execute('SELECT filename,metadata_json,dam_asset_id FROM images WHERE filename IN ('+','.join('?' for _ in names)+')',names)}
        if any(name not in indexed for name in names):raise ValueError('部分图片不在当前品牌向量库，请重新检索选图')
    bodies=require_images(names,image_loader)
    headers,records,source_sheet=extract_product_rows(workbook_path,[indexed[name][0] for name in names],brand)
    height=sum(module['height'] for module in modules)
    canvas=Image.new('RGB',(WIDTH*2,height*2),'white');draw=ImageDraw.Draw(canvas)
    book=Workbook();sheet=book.active;sheet.title='首页线框'
    font_path=Path(os.environ.get('DAM_FONT_PATH', 'C:/Windows/Fonts/msyh.ttc'))
    if not font_path.is_file():raise ValueError('未找到中文字体，无法生成完整线框图片')
    fonts={}
    def font(size):
        if size not in fonts:fonts[size]=ImageFont.truetype(str(font_path),round(size*2))
        return fonts[size]
    def box(x,y,w,h,fill=None,border=None):
        if fill:draw.rectangle((round(x*2),round(y*2),round((x+w)*2)-1,round((y+h)*2)-1),fill=fill)
        if border:draw.rectangle((round(x*2),round(y*2),round((x+w)*2)-1,round((y+h)*2)-1),outline='#'+border,width=2)
    def text(value,x,y,w,h,size=16,color='#17304b',bold=False,align='center',fill=None):
        if fill:box(x,y,w,h,fill)
        # Raster text uses the same fixed text boxes and clips at the box boundary.
        layer=Image.new('RGBA',(max(1,round(w*2)),max(1,round(h*2))),(0,0,0,0));painter=ImageDraw.Draw(layer)
        lines=[];line=''
        for character in str(value):
            if character=='\n':lines.append(line);line='';continue
            if line and painter.textlength(line+character,font=font(size))>w*2-8:lines.append(line);line=character
            else:line+=character
        lines.append(line)
        for i,line in enumerate(lines):
            length=painter.textlength(line,font=font(size));tx=(w*2-length)/2 if align=='center' else 2
            painter.text((tx,i*size*2*1.4),line,font=font(size),fill=color)
        canvas.paste(layer,(round(x*2),round(y*2)),layer)
    def picture(name,x,y,w,h,number):
        if not name:
            box(x,y,w,h,'#f0f1f2','A5B3C1');text('图片占位',x,y+h/2-15,w,30,14,'#8796a6');return
        tw,th=round(w*2),round(h*2);tile=Image.new('RGBA',(tw,th),(255,255,255,0))
        try:
            with Image.open(io.BytesIO(bodies[name])) as opened:
                image=ImageOps.contain(ImageOps.exif_transpose(opened).convert('RGBA'),(tw,th),Image.Resampling.LANCZOS)
                tile.alpha_composite(image,((tw-image.width)//2,(th-image.height)//2))
        except (OSError,Image.DecompressionBombError) as exc:raise ValueError('DAM 图片无法读取：'+name) from exc
        painter=ImageDraw.Draw(tile);painter.rectangle((10,10,58,44),fill=(255,255,255,225));painter.text((18,10),str(number),font=font(12),fill='#17304b')
        canvas.paste(tile,(round(x*2),round(y*2)),tile)
    offset=0;ordinal=0;info=[]
    for module_index,module in enumerate(modules,1):
        h=module['height'];box(0,offset,WIDTH,h,module['background'])
        text(module['title'],24,offset+20,672,36,24,bold=True)
        text(module['subtitle'],24,offset+62,672,30,16,'#64748b')
        for slot_index,(slot,(x,y,w,ph)) in enumerate(zip(module['slots'],geometry(module)),1):
            name=slot['filename']
            if name:ordinal+=1;info.append((ordinal,module_index,slot_index,module,slot))
            picture(name,x,offset+y,w,ph,ordinal)
            if module['type']=='story':
                text(module['body'],368,offset+108,328,h-210,17,align='left');text(slot['button'],368,offset+h-72,160,32,15,'#ffffff',fill='#243b4b')
            else:
                text(slot['name'],x,offset+h-168,w,44,16)
                text(slot['price'],x,offset+h-118,w,24,16)
                text(slot['button'],x+8,offset+h-86,w-16,28,14,'#ffffff',fill='#243b4b')
                text(slot['note'],x,offset+h-46,w,24,12,'#64748b')
        draw.line((0,(offset+h)*2-1,WIDTH*2,(offset+h)*2-1),fill='#aeb8c1',width=2)
        offset+=h
    build_excel_layout(sheet,modules,bodies)
    build_product_sheet(book,headers,records,info,indexed)
    png=io.BytesIO();canvas.save(png,format='PNG');excel=io.BytesIO();book.save(excel)
    return {'首页线框.png':png.getvalue(),'首页线框.xlsx':excel.getvalue()}



def build_excel_layout(sheet, modules, bodies):
    """Use normal Excel rows and twelve aligned columns, following the reference."""
    sheet.sheet_view.showGridLines=False
    sheet.sheet_view.zoomScale=90
    sheet.column_dimensions['A'].width=3
    for col in range(2,14):
        sheet.column_dimensions[get_column_letter(col)].width=9
    sheet.sheet_format.defaultRowHeight=15
    sheet.sheet_properties.pageSetUpPr.fitToPage=True
    sheet.page_setup.orientation='portrait'
    sheet.page_setup.fitToWidth=1
    sheet.page_setup.fitToHeight=0
    sheet.print_options.horizontalCentered=True
    col_px=68
    def label(value,row,left=2,right=13,size=12,bold=False,fill=None,color='222222',height=27):
        sheet.row_dimensions[row].height=height
        sheet.merge_cells(start_row=row,start_column=left,end_row=row,end_column=right)
        cell=sheet.cell(row,left,str(value));cell.data_type='s'
        cell.font=Font(name='Microsoft YaHei',size=size,bold=bold,color=color)
        cell.alignment=Alignment(horizontal='center',vertical='center',wrap_text=True)
        if fill:
            for col in range(left,right+1):sheet.cell(row,col).fill=PatternFill('solid',fgColor=fill)
    def outline(top,bottom,left,right):
        edge=Side(style='thin',color='A6A6A6')
        for row in range(top,bottom+1):
            for col in range(left,right+1):
                sheet.cell(row,col).border=Border(left=edge if col==left else Side(),right=edge if col==right else Side(),top=edge if row==top else Side(),bottom=edge if row==bottom else Side())
    def image(slot,row,left,right,height):
        width=(right-left+1)*col_px
        sheet.row_dimensions[row].height=(height+20)*.75
        sheet.merge_cells(start_row=row,start_column=left,end_row=row,end_column=right)
        name=slot['filename']
        if not name:
            cell=sheet.cell(row,left,'图片占位');cell.font=Font(name='Microsoft YaHei',size=12,color='808080')
            cell.alignment=Alignment(horizontal='center',vertical='center')
            return
        with Image.open(io.BytesIO(bodies[name])) as opened:
            tile=ImageOps.contain(ImageOps.exif_transpose(opened).convert('RGBA'),(max(1,width-24),max(1,round(height))),Image.Resampling.LANCZOS)
        stream=io.BytesIO();tile.save(stream,format='PNG');stream.seek(0)
        drawing=ExcelImage(stream)
        dx=(width-tile.width)/2;dy=(height+20-tile.height)/2
        drawing.anchor=OneCellAnchor(_from=AnchorMarker(col=left-1,row=row-1,colOff=pixels_to_EMU(dx),rowOff=pixels_to_EMU(dy)),ext=XDRPositiveSize2D(pixels_to_EMU(tile.width),pixels_to_EMU(tile.height)))
        sheet.add_image(drawing)
    row=2
    for module in modules:
        top=row
        label(module['title'],row,size=14,bold=True,fill='D9D9D9',height=33);row+=1
        if module['subtitle']:
            label(module['subtitle'],row,color='666666',height=30);row+=1
        if module['type']=='title':
            outline(top,row-1,2,13);row+=1;continue
        if module['type']=='story':
            ph=max(160,min(360,module['height']-140))
            image(module['slots'][0],row,2,7,ph)
            label(module['body'],row,8,13,height=(ph+20)*.75)
            row+=1
            label(module['slots'][0]['button'],row,8,13,fill='303030',color='FFFFFF')
            row+=1
        else:
            count=len(module['slots']);span=12//count
            names_row=row;image_row=row+1;price_row=row+2;button_row=row+3;note_row=row+4
            ph=max(140,min(360,module['height']-286))
            for index,slot in enumerate(module['slots']):
                left=2+index*span;right=left+span-1
                # The reference puts a concise product caption above each image.
                chars=max(12,int(span*col_px/12))
                lines=max((len(part)+chars-1)//chars for part in (slot['name'] or ' ').split('\n'))
                name_height=max(36,min(120,lines*18))
                label(slot['name'],names_row,left,right,height=max(name_height,sheet.row_dimensions[names_row].height or 0))
                image(slot,image_row,left,right,ph)
                label(slot['price'],price_row,left,right)
                label(slot['button'],button_row,left,right,fill='303030',color='FFFFFF')
                label(slot['note'],note_row,left,right,size=10,color='666666',height=30)
                outline(names_row,note_row,left,right)
            row=note_row+1
        outline(top,row-1,2,13)
        sheet.row_dimensions[row].height=15;row+=1
    sheet.print_area=f'B2:M{row-1}'


def build_product_sheet(book,headers,records,info,indexed):
    products=book.create_sheet('商品信息')
    products.sheet_view.showGridLines=False
    products.sheet_view.zoomScale=85
    preferred=['货号','货号名称','短标题','品牌','实际售价','吊牌价','库存（货号）','品类','性别']
    ordered=[name for name in preferred if name in headers]+[name for name in headers if name not in preferred]
    indices=[headers.index(name) for name in ordered]
    prefix=['图片编号','楼层','位置']
    suffix=['匹配状态','商品名称文案','价格文案','按钮文案','备注','图片文件名']
    products.append(prefix+ordered+suffix)
    for (number,module_index,slot_index,module,slot),(status,lines,values) in zip(info,records):
        products.append([number,module['title'] or f'第{module_index}层',f'{module_index}-{slot_index}']+[values[i] for i in indices]+[status,slot['name'],slot['price'],slot['button'],slot['note'],slot['filename']])
    products.freeze_panes='E2'
    products.auto_filter.ref=products.dimensions
    products.print_title_rows='1:1'
    products.row_dimensions[1].height=36
    products.sheet_properties.outlinePr.summaryRight=False
    # Keep all master-table fields, with less-used detail folded to the right.
    detail_start=4+sum(name in headers for name in preferred)
    detail_end=3+len(ordered)
    if detail_start<=detail_end:
        products.column_dimensions.group(get_column_letter(detail_start),get_column_letter(detail_end),hidden=True)
        products.column_dimensions[get_column_letter(detail_end+1)].collapsed=True
    for col,name in enumerate(prefix+ordered+suffix,1):
        key=get_column_letter(col)
        width=16
        if name in ['图片编号','位置']:width=10
        elif name in ['楼层','货号名称','短标题','商品名称文案','备注','匹配状态']:width=28
        elif name=='图片文件名':width=45
        products.column_dimensions[key].width=width
        for row in range(1,products.max_row+1):
            cell=products.cell(row,col)
            if isinstance(cell.value,str):cell.data_type='s'
            cell.font=Font(name='Microsoft YaHei',size=11,bold=row==1,color='222222')
            cell.alignment=Alignment(horizontal='center' if row==1 or name in ['图片编号','位置'] else ('right' if isinstance(cell.value,(int,float)) else 'left'),vertical='center',wrap_text=True)
            cell.fill=PatternFill('solid',fgColor='D9D9D9' if row==1 else ('F5F5F5' if row%2==0 else 'FFFFFF'))
            if row==1:cell.border=Border(bottom=Side(style='thin',color='A6A6A6'))
            if name in ['实际售价','吊牌价','到手价格'] and row>1 and isinstance(cell.value,(int,float)):cell.number_format='0.00'
    for row in range(2,products.max_row+1):
        lines=1
        for col in range(1,products.max_column+1):
            # Hidden master detail should not inflate the visible reading rows.
            if detail_start<=col<=detail_end:continue
            value=str(products.cell(row,col).value or '')
            width=products.column_dimensions[get_column_letter(col)].width
            units=sum(2 if ord(char)>127 else 1 for char in value)
            lines=max(lines,math.ceil(units/max(1,width-2)))
        products.row_dimensions[row].height=max(30,min(90,lines*16+8))
