"""Prepare a product import list from authorized indexed selections."""
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit
import json,math,os,re,sqlite3,subprocess,tempfile
from collage_export import extract_product_rows

HEADERS=['平台ID','货号','商品名称','图片','吊牌价','活动价','到手价','前N到手价','自定义字段1','自定义字段2','自定义字段3','平台链接']
PRICE_FIELDS=HEADERS[4:8]

def text(value):
    if value is None:return ''
    if isinstance(value,float) and value.is_integer():return str(int(value))
    return str(value).strip()

def amount(value):
    if value is None or str(value).strip()=='':return None
    if isinstance(value,bool):raise ValueError('价格必须是有效金额')
    value=re.sub(r'[,，¥￥\s]','',str(value))
    try:number=float(value)
    except (ValueError,TypeError):raise ValueError('价格必须是有效金额')
    if not math.isfinite(number) or not 0<=number<=1e9:raise ValueError('价格必须是 0 至 10 亿之间的有效金额')
    return round(number,2)

def valid_url(value):
    value=text(value)
    parsed=urlsplit(value)
    return value if parsed.scheme in {'http','https'} and parsed.netloc and len(value)<=5000 else ''

def indexed_images(database,names):
    if not database:raise ValueError('请先选择当前品牌的图片向量库')
    with closing(sqlite3.connect(f'file:{Path(database).resolve().as_posix()}?mode=ro',uri=True)) as db:
        indexed={name:json.loads(meta) for name,meta in db.execute('SELECT filename,metadata_json FROM images WHERE filename IN ('+','.join('?' for _ in names)+')',names)}
    if any(name not in indexed for name in names):raise ValueError('部分图片不在当前品牌向量库，请重新选图')
    return indexed

def filename(row):
    if not isinstance(row,dict):raise ValueError('图片数据无效')
    name=text(row.get('filename') or row.get('image_filename'))
    if not name or Path(name).name!=name:raise ValueError('图片文件名无效')
    return name

def dam_urls_for_images(database,names,resolver):
    indexed_images(database,names)
    with closing(sqlite3.connect(f'file:{Path(database).resolve().as_posix()}?mode=ro',uri=True)) as db:
        assets=dict(db.execute('SELECT filename,dam_asset_id FROM images WHERE filename IN ('+','.join('?' for _ in names)+')',names))
    missing=[name for name in names if not assets.get(name)]
    if missing:raise ValueError(f'{len(missing)} 张图片未关联公司 DAM 资产，请先完成 DAM 关联：{missing[0]}')
    urls=resolver(sorted({str(assets[name]) for name in names}))
    output={name:valid_url(urls.get(str(assets[name]))) for name in names}
    missing=[name for name,url in output.items() if not url]
    if missing:raise ValueError(f'{len(missing)} 张图片未能取得 DAM 图片网址，请重试或检查 DAM 登录状态')
    return output


def preview_product_list(data,database,workbook_path,brand,base_url,dam_url_resolver):
    images=data.get('images')
    if not isinstance(images,list) or not 1<=len(images)<=200:raise ValueError('请选择 1 至 200 张图片')
    names=[filename(row) for row in images]
    indexed=indexed_images(database,names)
    # Product lists have one row per SKU, using its first selected image.
    chosen=[];seen=set()
    for row,name in zip(images,names):
        sku=text(indexed[name].get('product_id'))
        identity=sku or name
        if identity not in seen:chosen.append((row,name,sku));seen.add(identity)
    urls=dam_urls_for_images(database,[name for _,name,_ in chosen],dam_url_resolver)
    if workbook_path and Path(workbook_path).is_file():
        headers,records,_=extract_product_rows(workbook_path,[indexed[name] for _,name,_ in chosen],brand)
    else:
        headers=[];records=[('无商品大表，信息待补充',None,[]) for _ in chosen]
    use_product_id=data.get('platform_id_mode')=='product_id'
    output=[]
    for (row,name,sku),(status,_,values) in zip(chosen,records):
        master=dict(zip(headers,values));meta=indexed[name]
        def first(*keys):return next((master.get(key) for key in keys if text(master.get(key))),None)
        record={key:'' for key in HEADERS}
        record['平台ID']=text(first('产品ID')) if use_product_id else ''
        record['货号']=sku
        record['商品名称']=text(first('短标题','副标题（品名）','标题')) or text(meta.get('semantic_name'))
        record['图片']=urls[name]
        for target,keys in [('吊牌价',('吊牌价',)),('活动价',('活动价',)),('到手价',('实际售价',)),('前N到手价',('前N到手价',))]:
            value=first(*keys)
            try:price=amount(value)
            except ValueError:price=None
            record[target]=price
        output.append({'filename':name,'status':status,'values':record})
    return {'headers':HEADERS,'records':output,'skipped_images':len(images)-len(chosen)}

def validate_records(data,database):
    records=data.get('records')
    if not isinstance(records,list) or not 1<=len(records)<=200:raise ValueError('请先生成商品清单')
    names=[filename(row) for row in records];indexed_images(database,names)
    output=[]
    for row in records:
        values=row.get('values')
        if not isinstance(values,dict):raise ValueError('商品清单数据无效')
        clean={}
        for field in HEADERS:
            value=values.get(field)
            if field=='平台链接':clean[field]='';continue
            if field in PRICE_FIELDS:clean[field]=amount(value);continue
            if value is not None and not isinstance(value,(str,int,float)):raise ValueError('清单字段必须是文字')
            value=text(value)
            if len(value)>(5000 if field=='图片' else 1000):raise ValueError('清单字段过长')
            if field=='图片' and value and not valid_url(value):raise ValueError('图片列请填写 http 或 https 图片链接')
            clean[field]=value
        output.append([clean[field] for field in HEADERS])
    return output

def build_product_list_file(data,database,dam_url_resolver):
    rows=validate_records(data,database)
    urls=dam_urls_for_images(database,[filename(row) for row in data['records']],dam_url_resolver)
    for row,record in zip(rows,data['records']):row[3]=urls[filename(record)]
    from product_list_xlsx import make_xlsx
    return {'商品清单.xlsx': make_xlsx(HEADERS, rows)}
