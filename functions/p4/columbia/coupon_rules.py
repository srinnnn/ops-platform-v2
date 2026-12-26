import collections
import re

COUPONS = ('满2000减200', '满1000减100')
EXPECTED_USAGE = {
    '满2000减200':'满2000减200元券，单笔订单实付满2000元及以上可使用。',
    '满1000减100':'满1000减100元券，单笔订单实付满1000元及以上可使用。',
}



def validate_capture(coupons):
    if not isinstance(coupons, list) or len(coupons) != len(COUPONS):
        raise ValueError('两张优惠券尚未全部采集完成')
    if collections.Counter(c.get('name') for c in coupons) != collections.Counter(COUPONS):
        raise ValueError('优惠券名称缺失或重复')
    ids = [c.get('id') for c in coupons]
    if any(not isinstance(i, str) or not re.fullmatch(r'[0-9]+', i) for i in ids) or len(set(ids)) != len(ids):
        raise ValueError('优惠券ID缺失、无效或重复')
    for coupon in coupons:
        if coupon.get('complete') is not True:
            raise ValueError('优惠券采集不完整：' + coupon['name'])
        if 'usage_rules_recheck_text' in coupon and [normalize_rule_line(s) for s in usage_rule_lines(coupon.get('usage_rules_text'))] != [normalize_rule_line(s) for s in usage_rule_lines(coupon['usage_rules_recheck_text'])]:
            raise ValueError('前后采集的券金额使用规则说明行不一致')
        mode, products = coupon.get('mode'), coupon.get('products')
        if not isinstance(products, list):
            raise ValueError('缺少商品清单')
        if mode == '全部商品':
            if products:
                raise ValueError('全部商品模式与已采集清单矛盾')
            continue
        if mode != '指定商品' or not products:
            raise ValueError('商品适用范围不明确或指定商品为空')
        if isinstance(coupon.get('total'), bool) or coupon.get('total') != len(products):
            raise ValueError('指定商品总数与采集条数不符')
        product_ids = [p.get('id') for p in products]
        if (any(not isinstance(i, str) or not re.fullmatch(r'[0-9]+', i) for i in product_ids)
                or len(set(product_ids)) != len(product_ids)):
            raise ValueError('商品ID缺失、无效或重复')
        if any(not isinstance(p.get('name'), str) for p in products):
            raise ValueError('商品名称数据类型无效')
        pages = coupon.get('pages')
        if not isinstance(pages, int) or isinstance(pages, bool) or not 1 <= pages <= len(products):
            raise ValueError('指定商品页数无效')
        numbers = [p.get('page') for p in products]
        if any(not isinstance(n, int) or isinstance(n, bool) or n < 1 or n > pages for n in numbers):
            raise ValueError('商品来源页码无效')
        if set(numbers) != set(range(1, pages + 1)) or numbers != sorted(numbers):
            raise ValueError('商品分页缺失或顺序异常')

def normalize_rule_line(value):
    value=re.sub(r'\s+','',value).lstrip('-－—•·')
    return value.replace(',', '，').rstrip('。.')

def usage_rule_lines(value):
    if not isinstance(value,str):return []
    return [line.strip() for line in value.splitlines() if line.strip() and
            re.match(r'(?:满\s*\d.*?减|单笔订单实付|减\s*\d+\s*元券)',
                     re.sub(r'^\s*[-－—•·]?\s*','',line))]

def compare_usage_rule(coupon):
    expected=EXPECTED_USAGE[coupon['name']]
    lines=usage_rule_lines(coupon.get('usage_rules_text'))
    record={'coupon':coupon['name'],'coupon_id':coupon['id'],'kind':'usage_rule','style':'',
            'item':'使用规则','expected':expected,'actual':'\n'.join(lines),
            'status':'待确认','reason':'','brand_rows':[],'products':[]}
    if len(lines)!=1:
        record['reason']='使用规则文本框中未找到券金额与使用门槛说明行' if not lines else '使用规则文本框中找到多条券金额或使用门槛说明，不能唯一确定'
    elif normalize_rule_line(lines[0])!=normalize_rule_line(expected):
        record.update(status='不一致',reason='券金额或使用门槛说明行与当前优惠券不对应')
    else:
        record.update(status='一致',reason='券金额与实付门槛说明对应当前优惠券；其余行不核对')
    return record
