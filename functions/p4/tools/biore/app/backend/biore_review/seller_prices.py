"""Validate allowlisted seller common-price receipts, not a server signature."""
import re
from datetime import datetime,timedelta,timezone
from decimal import Decimal
from .coupon_receipts import validate_seller_session
from .store import canonical,digest

ENDPOINT='https://shell.mkt.taobao.com/oneclick/getSkuList'
LABEL='当前普惠券后价'
NOTE='卖家后台普惠口径，不代表每个买家的个人结算价；仅覆盖一件该SKU'

def money(value):
    if not isinstance(value,str) or not re.fullmatch(r'\d{1,12}(?:\.\d{1,2})?',value):
        raise ValueError('后台普惠价格/优惠金额缺失或无效')
    return Decimal(value)

def timestamp(value):
    try:
        value=datetime.fromisoformat(value)
        if value.tzinfo is None:raise ValueError()
        return value
    except (TypeError,ValueError):raise ValueError('后台普惠价格回执时间无效') from None

def validate_price(data,item_id,captured_at,evaluated_at=None,started_at=None):
    current=evaluated_at or datetime.now(timezone.utc)
    captured=timestamp(captured_at)
    if data.get('price_source')!='seller_common' or data.get('label')!=LABEL or data.get('account_mode')!='seller':
        raise ValueError('后台普惠价格来源/标签/账号口径不一致')
    validate_seller_session(data.get('seller_session'),item_id,captured_at,current)
    r=data.get('price_receipt')
    if not isinstance(r,dict) or set(r)!={'query','received_at','payload','fields_sha256'}:
        raise ValueError('后台普惠价格回执缺失或结构无效')
    if r['query']!={'endpoint':ENDPOINT,'method':'GET','params':{'itemId':item_id}}:
        raise ValueError('后台普惠价格查询不是当前商品的只读接口')
    received=timestamp(r['received_at'])
    if received>captured or current-received>timedelta(minutes=15) or captured>current+timedelta(seconds=30):
        raise ValueError('后台普惠价格回执过期或时间乱序')
    if started_at:
        earliest=timestamp(started_at)-timedelta(seconds=2)
        if received<earliest or timestamp(data['seller_session']['received_at'])<earliest:
            raise ValueError('后台普惠价格不是本轮新鲜读取')
    p=r['payload']
    if not isinstance(p,dict) or set(p)!={'item_id','can_show','sku_present','skus'} or p['item_id']!=item_id or p['can_show'] is not True or p['sku_present'] is not True:
        raise ValueError('后台普惠价格响应商品或SKU范围不一致')
    if digest(canonical(p).encode())!=r['fields_sha256']:
        raise ValueError('后台普惠价格字段与回执哈希不一致')
    skus=p['skus']
    if not isinstance(skus,list) or not 1<=len(skus)<=2000:raise ValueError('后台普惠价格SKU列表缺失或过大')
    ids=set()
    for s in skus:
        if not isinstance(s,dict) or set(s)!={'sku_id','title','origin_price','activity_price','price','discounts','extra_discounts'}:
            raise ValueError('后台普惠SKU字段无效')
        if not isinstance(s['sku_id'],str) or not re.fullmatch(r'\d{5,30}',s['sku_id']) or s['sku_id'] in ids:
            raise ValueError('后台普惠SKU缺失或重复')
        ids.add(s['sku_id'])
        if not isinstance(s['title'],str) or len(s['title'])>300:raise ValueError('后台普惠SKU名称无效')
        for key in ['origin_price','activity_price','price']:money(s[key])
        for key in ['discounts','extra_discounts']:
            if not isinstance(s[key],list) or len(s[key])>100:raise ValueError('后台普惠优惠明细无效')
            for d in s[key]:
                if not isinstance(d,dict) or set(d)!={'title','name','description','amount','active','addition'}:raise ValueError('后台普惠优惠字段无效')
                for field,limit in [('title',300),('name',80),('description',300)]:
                    if not isinstance(d[field],str) or len(d[field])>limit:raise ValueError('后台普惠优惠描述无效')
                money(d['amount'])
                if type(d['active']) is not bool or type(d['addition']) is not bool:raise ValueError('后台普惠优惠生效标记无效')
    return p,received

def selected_price(data,entry,captured_at,evaluated_at=None):
    p,received=validate_price(data,entry.item_id,captured_at,evaluated_at)
    if data.get('sku_id')!=entry.sku_id:raise ValueError('后台普惠价格采集SKU与本期记录不一致')
    if entry.quantity!=1:raise ValueError('后台普惠价格仅验证一件该SKU，多件/凑单口径未适配')
    selected=[s for s in p['skus'] if s['sku_id']==entry.sku_id]
    if len(selected)!=1:raise ValueError('后台普惠价格响应未找到指定SKU')
    s=selected[0]
    discounts=s['discounts']+s['extra_discounts']
    if any(not d['active'] for d in discounts):raise ValueError('后台普惠价格优惠包含未生效项，口径需确认')
    if money(s['activity_price'])-sum((money(d['amount']) for d in discounts),Decimal(0))!=money(s['price']):
        raise ValueError('后台普惠价格与活动价、优惠明细无法算术对齐')
    return s,received
