"""Small samples from the chosen columns, including sheets without known headers."""
from collections import Counter
from .standard_values import read_standard
from .workbook import FormulaEngine


def column_samples(book,request):
    sheet=next((s for s in book['sheets'] if s['name']==request.sheet),None)
    if sheet is None:raise ValueError('工作表不存在，请重新选择')
    engine=FormulaEngine(book);result={}
    for field,column in request.columns.items():
        if not column:continue
        samples=[]
        for row in range(request.start_row,min(request.end_row,request.start_row+2)+1):
            address=f'{column}{row}';cell=sheet['cells'].get(address)
            value,state,error=read_standard(engine,request.sheet,address,field,cell)
            samples.append({'cell':address,'value':str(value) if value is not None else None,'error':error,'state':state['state']})
        result[field]=samples
    return {'sheet':request.sheet,'columns':result}


def mapping_validation(output,mapping):
    entries=output['entries'];errors=[];warnings=[]
    labels={'item_id':'商品ID','sku_id':'SKU','activity_price':'活动价','target_price':'实际到手价','official_discount':'官方立减','coupon_discount':'商品券','item_discount':'店铺立减','gift':'赠品'}
    for field,label in labels.items():
        if not mapping.columns.get(field) and field not in mapping.absent_fields:errors.append(f'{label}尚未指定列，请填写列字母'+('或明确选择本表没有该项' if field not in {'item_id','activity_price','target_price'} else ''))
    if not entries:errors.append('这个范围没有读到有效商品，请核对商品ID列和数据起止行')
    if len(entries)>2000:errors.append('本次读到超过2000条记录，请明确拆分核查范围；不会只取前2000条')
    for field in ('activity_price','target_price'):
        if entries and all(e.get(field) is None for e in entries):errors.append(labels[field]+'列没有读到有效金额，请核对列字母和数据范围')
    pairs=Counter((e['item_id'],e['sku_id']) for e in entries if e['sku_id'])
    duplicate={p for p,n in pairs.items() if n>1}
    if duplicate:
        rows=[str(e['source']['row']) for e in entries if (e['item_id'],e['sku_id']) in duplicate]
        errors.append('同一商品和规格重复，涉及原表第'+ '、'.join(rows[:20])+'行，请调整范围或原表，不能重复核查')
    for field in ('sku_id','activity_price','target_price'):
        count=sum(e.get(field) is None for e in entries)
        if count:warnings.append(f'{count}条记录缺少{labels[field]}，会保留并在相应核验中标为待确认')
    if output['excluded']:warnings.append(f"有{len(output['excluded'])}行未读到有效商品ID，需要确认这些行是否属于商品")
    return {'passed':not errors,'errors':errors,'warnings':warnings}
