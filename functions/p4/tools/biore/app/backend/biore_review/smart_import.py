"""Suggest product blocks from file semantics; all scope/rules still need confirmation."""
import re
from datetime import datetime,timedelta,timezone
from .templates import signature

CORE={'item_id','sku_id','activity_price','official_discount','coupon_discount','item_discount','target_price','gift','label'}
ZONE=timezone(timedelta(hours=8))
DATE=r'(?:(20\d{2})[./年-])?(\d{1,2})[./月-](\d{1,2})(?:日)?(?:\s*(\d{1,2})[点时:](?:(\d{1,2})分?)?)?'

def propose_period(name,current):
    match=re.search(DATE+r'\s*[-—~～至]\s*'+DATE,name)
    if not match:return None
    y,m,d,h,minute,y2,m2,d2,h2,minute2=match.groups()
    year=int(y or y2 or current.year);end_year=int(y2 or year)
    if not y2 and int(m2)<int(m):end_year+=1
    try:
        start=datetime(year,int(m),int(d),int(h or 0),int(minute or 0),tzinfo=ZONE)
        end=datetime(end_year,int(m2),int(d2),int(h2) if h2 else 23,int(minute2) if minute2 else (0 if h2 else 59),59 if minute2 or not h2 else 0,tzinfo=ZONE)
        if end<=start:return None
    except ValueError:return None
    return {'start':start.isoformat(),'end':end.isoformat(),'year_inferred':not bool(y or y2),'source':'工作表名称：'+name}

def import_options(output,current=None):
    current=current or datetime.now(ZONE);options=[]
    for sheet in output['sheets']:
        if sheet['hidden']:continue
        for block in sheet['blocks']:
            cols={k:v for k,v in block['columns'].items() if k in CORE}
            reuse=block.get('reuse')
            if reuse:cols.update({k:v for k,v in reuse['columns'].items() if k in CORE})
            if not any(k in cols or block['candidates'].get(k) for k in ['activity_price','target_price','coupon_discount','gift']):continue
            period=propose_period(sheet['name'],current)
            active=bool(period and datetime.fromisoformat(period['start'])<=current<=datetime.fromisoformat(period['end']))
            quality=sum(k in cols for k in ['sku_id','activity_price','target_price','coupon_discount','gift'])
            # A current activity with a complete SKU/price block outranks side tables.
            score=quality*100+(500 if active else 0)+(10 if reuse else 0)
            option={'id':signature([sheet['name'],block['id']])[:20],'sheet':sheet['name'],'block_id':block['id'],
                    'start_row':block['start_row'],'end_row':block['end_row'],'item_rows':block['item_rows'],'columns':cols,
                    'ambiguous_fields':[k for k in block['ambiguous_fields'] if k in CORE and k not in cols],
                    'field_candidates':{k:v for k,v in block['candidates'].items() if k in CORE},
                    'period':period,'active':active,'score':score,'reused_mapping_id':reuse['mapping_id'] if reuse else None}
            if 'row_numbers' in block:
                option['row_numbers']=block['row_numbers']
            options.append(option)
    options.sort(key=lambda x:(-x['score'],x['sheet'],x['block_id']))
    best=options[0] if options and (len(options)==1 or options[0]['score']>options[1]['score']) else None
    return {'options':options,'recommended_id':best['id'] if best else None,
            'notice':'自动识别仅提出本次清单建议；请确认商品范围、活动时间和规则。并列候选不会自动拼接。'}
