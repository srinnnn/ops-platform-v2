"""Unchanged synthetic sample helpers from the original Columbia workflow fixture."""
from p4.integration import three_brand_http as fixture


def sheet(sheets):
    return fixture.encoded('synthetic-original', fixture.workbook(sheets))


def sample(mode, variant='PASS'):
    """沿用 test_brand_review 的原工具业务样例，不增加计算规则。"""
    body = {'mode':mode, 'all_sizes_confirmed':True}
    records = None
    if mode == 'legacy':
        body['files'] = {
            'brand':sheet({'1017-1018社群选品':[['SAP#','SAP Style','活动价'],['1234567001','1234567',80]]}),
            'platform':sheet({'Sheet0':[['商品ID','商品编码','商品名称','SKUID','规格值','活动价'],
                                      ['1','1234567','synthetic','2','001 黑色,S',80]]})}
    elif mode in ('fixed-price', 'fixed-price-custom'):
        body['files'] = {
            'brand':sheet({'商品清单':[['SKU','JDE Style','JDE SKU','D11申请价'],['1234567001','AB1234','AB1234001',80]]}),
            'platform':sheet({'Sheet0':[['商品ID','商品编码','商品名称','SKUID','规格值','一口价','错误信息'],
                                      ['1','1234567','AB1234','2','001 黑色,S',80,'']]})}
        if mode == 'fixed-price-custom':
            body.update(brand_price_column='D', platform_price_column='F')
    elif mode == 'membership':
        body.update(brand_sheet='scope', files={
            'brand':sheet({'scope':[['Material SKU','SKU','Description'],['1234567001','AB1234001','synthetic']]}),
            'platform':sheet({'Sheet0':[['商品ID','商品编码','商品名称','错误信息'],['1','1234567','AB1234','']]}),
            'master':sheet({'Sheet0':[['在售商品id','商品编码','SKUID','规格编码'],['1','1234567','2','1234567001-S']]})})
    elif mode == 'direct':
        body.update(brand_sheet='first', brand_price_column='C', second_sheet='second', second_price_header='单价', files={
            'brand':sheet({'first':[['SAP','SKU','价格'],['1234567001','AB1234001',80]]}),
            'second':sheet({'second':[['Material SKU','SKU','单价'],['1234567001','AB1234001',80]]}),
            'platform':sheet({'Sheet0':[['商品ID','商品编码','商品名称','SKUID','规格值','活动价','错误信息'],
                                      ['1','1234567','AB1234','2','001 黑色,S',81 if variant == 'FAIL' else 80,'']]}),
            'master':sheet({'Sheet0':[['在售商品id','商品名称','商品编码','SKUID','规格编码','规格组合'],
                                    ['1','AB1234','1234567','2','1234567001-S','001 黑色.S']]})})
    elif mode == 'web':
        body, raw, _ = fixture.materials('columbia')
        records = raw['records']
    elif mode == 'coupon':
        body.update(sheet='coupon', column='A', files={'brand':sheet({'coupon':[['JDE Style'],['AB1234']]})})
        records = [dict(id=cid, name=name, complete=True, mode='全部商品', products=[], usage_rules_text=text)
            for cid, name, text in (('68114886','满2000减200','满2000减200元券，单笔订单实付满2000元及以上可使用。'),
                                   ('68116882','满1000减100','满1000减100元券，单笔订单实付满1000元及以上可使用。'))]
    else:
        raise AssertionError('unsupported existing sample')
    return body, records

