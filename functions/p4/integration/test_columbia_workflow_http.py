"""④原 Columbia 七模式：合成原表，真实 Core/Functions HTTP，原预览和算法。"""
import base64
from copy import deepcopy
from hashlib import sha256
import json

from p4.integration import three_brand_http as fixture
from p4.integration.test_three_brand_http import real_core
from p4.platform import digest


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


def archive_bytes(employee, outsider, task, item):
    path = fixture.PREFIX+'/tasks/'+task['task_id']+'/files/'+item['file_id']
    assert outsider.post(path+'/access-authorizations').status_code in (403,404)
    assert employee.get(path).status_code in (403,404,422)
    grant = fixture.json_result(employee.post(path+'/access-authorizations'))
    response = employee.get(path, params={'authorization_id':grant['authorization_id']})
    assert response.status_code == 200
    assert len(response.content) == item['size'] and sha256(response.content).hexdigest() == item['sha256']
    return response.content


def verify_original_fields(mode, expected, result):
    rows = result['records']
    if mode in ('legacy','fixed-price','fixed-price-custom','direct'):
        assert len(rows) == 1
        row = rows[0]
        assert row['sap'] == '1234567001' and row['sku_id'] == '2'
        assert row['brand_price'] == '80.00'
        assert row['platform_price'] == ('81.00' if expected == 'FAIL' else '80.00')
        assert row['difference'] == ('1.00' if expected == 'FAIL' else '0.00')
        if mode == 'direct':
            assert row['price_source'] == '原表2' and row['source_sheet'] == 'second' and row['source_column'] == 'C'
            assert result['mapping_records'][0]['specification'] == '1234567001-S'
    elif mode == 'membership':
        assert len(rows) == result['summary']['matched_style_count'] == 1
        assert rows[0]['code'] == '1234567001' and rows[0]['status'] == '一致'
        assert result['mapping_records'][0]['product_code'] == '1234567'
        assert result['summary']['quantity_check'] == '一致'
    elif mode == 'web':
        assert len(rows) == 1
        assert rows[0]['brand_date'] == rows[0]['web_start'] == rows[0]['web_end'] == '2026-11-19'
        assert rows[0]['brand_speech'] == rows[0]['web_speech'] == 'SYNTHETIC'
        assert rows[0]['date_equal'] is True and rows[0]['speech_equal'] is True
    else:
        assert {row['coupon_id'] for row in rows} == {'68114886','68116882'}
        assert all(row['style'] == 'AB1234' and row['status'] == '匹配' for row in rows)
        assert len(result['rule_records']) == 2
        assert all(row['actual'] == row['expected'] and row['status'] == '一致' for row in result['rule_records'])
        selection = result['summary']['brand_selection']
        assert selection['sheet'] == 'coupon' and selection['column'] == 'A' and selection['header'] == 'JDE Style'


def test_columbia_original_workflows_real_core_functions_http(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'columbia')
    evidence = {'scope':'SYNTHETIC_NODE_4_COLUMBIA_BUSINESS_HTTP', 'merchant_access':'NOT_RUN',
                'execution_driver':'EMPLOYEE_HTTP_API', 'worker_native_client_executed':False,
                'real_merchant_identity_verified':False, 'tasks':[]}
    with real_core(tmp_path) as manifest:
        assert len(manifest['pilots']) == 1 and manifest['pilots'][0]['tool'] == 'columbia'
        pilot = manifest['pilots'][0]
        params = {key:pilot[key] for key in ('brand_id','shop_id')}
        query = {key:pilot[key] for key in ('brand_id','application_id')}
        with fixture.functions_server(manifest) as (origin, transport), fixture.session_client(
                origin, manifest['sessions']['user']) as employee, fixture.session_client(
                origin, manifest['sessions']['outsider']) as outsider, fixture.session_client(
                manifest['core_url'], manifest['sessions']['admin']) as admin:
            for mode, expected in [(mode,'PASS') for mode in ('legacy','fixed-price','fixed-price-custom','membership','direct','web','coupon')] + [('direct','FAIL')]:
                body, records = sample(mode, expected)
                path = fixture.PREFIX+'/columbia/tasks'
                headers = {'Idempotency-Key':'node4-columbia-'+mode+'-'+expected}
                # 原有人工确认必须在创建前完成，预览内容与指纹一起冻结。
                unconfirmed = deepcopy(body)
                if mode in ('legacy','fixed-price'):
                    unconfirmed.pop('all_sizes_confirmed')
                elif mode == 'web':
                    unconfirmed.pop('confirmed')
                    bad_year = deepcopy(body); bad_year['year'] = '2026'
                    assert employee.post(path,params=params,json=bad_year,headers=headers).status_code == 422
                assert employee.post(path,params=params,json=unconfirmed,headers=headers).status_code == 422
                preview = None
                if mode not in ('legacy','fixed-price','web'):
                    preview = fixture.json_result(employee.post(fixture.PREFIX+'/columbia/preview',params=params,json=body))
                    assert preview['preview'] and len(preview['preview_sha256']) == 64
                    body.update(preview_sha256=preview['preview_sha256'], selection_confirmed=True,
                                selection=preview['preview'])
                task = fixture.json_result(employee.post(path,params=params,json=body,headers=headers),(201,))
                tid = task['task_id']; taskpath = fixture.PREFIX+'/tasks/'+tid
                assert task['parameters']['confirmed'] is True
                if preview:
                    assert task['parameters']['selection'] == preview['preview']
                if mode == 'web':
                    assert task['parameters']['year'] == 2026
                assert fixture.json_result(employee.post(path,params=params,json=body,headers=headers),(201,))['task_id'] == tid
                if records is not None:
                    assert task['state'] == 'WAITING_FOR_CAPTURE'
                    # 恢复原任务必须保留同一款号选择/年份，不生成另一任务。
                    resumed = fixture.json_result(employee.post(path+'/'+tid+'/resume'))
                    assert resumed['task_id'] == tid and resumed['standard_sha256'] == task['standard_sha256']
                    packet = {'task_id':tid, 'standard_sha256':task['standard_sha256'], 'operation':mode,
                              'collection_complete':True, 'records':records, 'result':{'outcome':'FAIL'}}
                    task = fixture.json_result(employee.post(path+'/'+tid+'/captures',json=packet))
                    assert task['collection']['recordCount'] == len(records)
                assert task['review_outcome'] == expected and task['review_result']['producer'] == 'FUNCTIONS'
                verify_original_fields(mode, expected, task['result'])
                assert task['review_result']['result_sha256'] == digest(task['result'])
                assert task['file_archive']['state'] == 'VERIFIED'
                for phase in ('inputs','output'):
                    item = task['file_archive'][phase]['files'][0]
                    content = archive_bytes(employee,outsider,task,item)
                    stored = json.loads(content)
                    if phase == 'inputs':
                        assert digest(stored) == task['standard_sha256']
                        assert stored['parameters'] == task['parameters']
                        for role, source in body['files'].items():
                            assert base64.b64decode(stored['files'][role]['base64']) == base64.b64decode(source['base64'])
                    else:
                        assert stored['task_id'] == tid and stored['result'] == task['result']
                        assert stored['standard_sha256'] == task['standard_sha256']
                    (tmp_path/(mode+'-'+expected+'-'+phase+'.json')).write_bytes(content)
                reread = fixture.json_result(employee.get(taskpath))
                assert reread['review_result'] == task['review_result'] and reread['result'] == task['result']
                resumed = fixture.json_result(employee.post(path+'/'+tid+'/resume'))
                assert resumed['task_id'] == tid and resumed['review_result'] == task['review_result']
                detail = fixture.json_result(admin.get('/api/core/v1/admin/review-collections/'+tid,params=query))
                assert detail['operation'] == mode and detail['outcome'] == expected
                assert detail['review_result'] == task['review_result'] and detail['timing'] == task['timing']
                evidence['tasks'].append({'task_id':tid,'mode':mode,'outcome':expected,
                    'standard_sha256':task['standard_sha256'],'result_sha256':task['review_result']['result_sha256'],
                    'timing':task['timing'],'preview_confirmed':preview is not None,
                    'files_verified':2,'summary':task['result'].get('summary')})
            stats = fixture.json_result(admin.get('/api/core/v1/admin/review-collections/summary',params=query))
            assert stats['total'] == stats['result_count'] == 8
            assert stats['outcomes'] == {'PASS':7,'FAIL':1,'UNKNOWN':0}
            evidence['actual_core_http_requests'] = transport.request_count
            evidence['monitor_total'] = stats['total']
            (tmp_path/'node4-columbia-evidence.json').write_text(json.dumps(evidence,ensure_ascii=False,indent=2),encoding='utf-8')
