"""④：Rapido 原业务合成样例；真实 Core/Functions，未访问商家。"""
from base64 import b64decode
from hashlib import sha256
import json

from p4.integration import three_brand_http as fixture
from p4.integration.test_three_brand_http import real_core
from p4.platform import digest


def materials(operation):
    """The mapped sheet is explicitly a synthetic human work product, not raw input."""
    book, encode = fixture.workbook, fixture.encoded
    if operation == 'price':
        files = {
            'price': book({'调价': [['SPU', '吊牌价', '页面价'], ['SYNTHETIC001', 100, 80]]}),
            'time': book({'时间': [['商品货号', '开始时间', '结束时间'],
                                  ['SYNTHETIC001', '2026-12-09 09:00:01', '2026-12-09 10:00:59']]})}
        backend = book({'后台': [['款号', 'SKU', '吊牌价', '售价', '促销开始时间', '促销结束时间'],
                                ['SYNTHETIC001', '001', 100, 81, '2026-12-09 09:00:59', '2026-12-09 10:00:01']]})
        return {'operation': operation, 'files': {k: encode(k, v) for k, v in files.items()}}, {'files': {'backend': encode('backend', backend)}}, 'FAIL'
    if operation == 'listing_before':
        colors = [[], [], ['', 'A', '藏蓝', 'A']]
        sizes = [[], [], [], ['', '', '', '', '095', '165/68A(095)', '095']]
        categories = [[], [], [''] * 13 + ['21', '裤装', 1001]]
        rules = book({'颜色编码&规格值': colors, '尺码编码&规格值': sizes, '商品所属分类id': categories})
        raw = book({'原始三列': [['商品编码', '标题', '吊牌价'],
                              ['CN0021123A095', 'RAPIDO 2026秋冬新款运动长裤', 100]]})
        mapped = book({'人工已加工': [
            ['商家编码', '货号', '颜色', '颜色2', '尺寸', '尺寸2', '尺寸2', '吊牌价', '标题', '所属分类', '所属分类2', '性别'],
            ['CN0021123A095', 'CN0021123', 'A', '藏蓝', '095', '165/68A(095)', '095', 100,
             'RAPIDO 2026秋冬新款运动长裤', '21', 1001, 'CN']]})
        return {'operation': operation, 'size_mode': 'new',
                'files': {'rules': encode('rules', rules), 'original': encode('raw-three-columns', raw)}}, {
                    'files': {'processed': encode('synthetic-manually-mapped', mapped)}}, 'PASS'
    if operation == 'listing_after':
        price = book({'调价': [['商品货号', '销售价', '促销价/换购价'], ['SYNTHETIC001', 100, 80]]})
        backend = book({'后台': [['款号', 'SKU', '吊牌价', '促销价（元）'], ['SYNTHETIC001', '001', 100, 80]]})
        return {'operation': operation, 'files': {'price': encode('price', price)}}, {
            'files': {'backend': encode('backend', backend)}}, 'PASS'
    return {'operation': 'coupon', 'coupon_ids': ['123', '124'], 'files': {}}, {
        'records': [{'url': 'https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=' + ident,
                     'fields': {'优惠券类型': '满减券', '优惠券名称': 'SYNTHETIC ' + ident,
                                '有效期—开始时间': '2026-12-09 00:00', '有效期—结束时间': '2026-12-11 23:59'}, 'pageSchema': []}
                    for ident in ('123', '124')]}, 'PASS'


def download(employee, task, item):
    path = fixture.PREFIX + '/tasks/' + task['task_id'] + '/files/' + item['file_id']
    grant = fixture.json_result(employee.post(path + '/access-authorizations'))
    response = employee.get(path, params={'authorization_id': grant['authorization_id']})
    assert response.status_code == 200
    assert len(response.content) == item['size'] and sha256(response.content).hexdigest() == item['sha256']
    return response.content


def verify_original_fields(operation, result):
    if operation == 'coupon':
        assert {row['key'] for row in result['records']} == {'123', '124'}
        assert all(row['status'] == 'passed' for row in result['records'])
        assert result['timeReview']['timezone'] == 'Asia/Shanghai'
        assert result['timeReview']['fixedCount'] == 2 and result['timeReview']['pendingCount'] == 0
        assert result['timeReview']['overlapCount'] == 1
        return
    rows = result['results']
    if operation == 'price':
        assert len(rows) == 4
        price = next(row for row in rows if row['status'] == '不一致')
        assert (price['key'], price['sku'], price['actual'], price['expected']) == ('SYNTHETIC001', '001', 81, 80)
        assert price['source'] == '调价!C2' and price['target'] == '后台!D2'
        times = [row for row in rows if row.get('basis') == 'time']
        assert len(times) == 2 and all(row['status'] == '一致' and row['actual'] == row['expected'] for row in times)
        assert {row['actual'] for row in times} == {'2026-12-09 09:00', '2026-12-09 10:00'}
    elif operation == 'listing_before':
        assert len(rows) == 11 and result['skuCount'] == 1 and result['counts']['一致'] == 11
        expected = {'B 货号': 'CN0021123', 'C 颜色': 'A', 'D 颜色2': '藏蓝', 'E 尺寸': '095',
                    'F 尺寸2': '165/68A(095)', 'K 所属分类2': 1001, 'L 性别': 'CN'}
        for field, value in expected.items():
            row = next(row for row in rows if row['field'] == field)
            assert row['sku'] == 'CN0021123A095' and row['status'] == '一致'
            assert row['actual'] == row['expected'] == value
            assert row['source'] == {'sheet': '人工已加工', 'row': 2, 'cell': 'A2'}
            assert row['target']['row'] == 2 and row['sourceFileRole'] == 'mapped'
    else:
        assert len(rows) == 2 and result['sourceCount'] == result['matchedCount'] == 1
        assert all(row['key'] == 'SYNTHETIC001' and row['sku'] == '001' and row['status'] == '一致' for row in rows)
        assert {row['field']: (row['expected'], row['actual']) for row in rows} == {'吊牌价': (100, 100), '促销价': (80, 80)}
        assert next(row for row in rows if row['field'] == '促销价')['source'] == {'sheet': '调价', 'row': 2, 'cell': 'C2'}


def test_rapido_four_original_business_operations_http(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'rapido')
    factory = fixture.create_pilot_app
    def configured_app(root, authority, pilots, **kwargs):
        configured = [{**row, 'merchant_subject': 'SYNTHETIC MERCHANT',
                       'external_shop': {'code': 'SYNTHETIC-GG01', 'native_id': 'synthetic-19507', 'name': 'SYNTHETIC SHOP'}}
                      for row in pilots]
        return factory(root, authority, configured, **kwargs)
    monkeypatch.setattr(fixture, 'create_pilot_app', configured_app)
    records = []
    with real_core(tmp_path) as manifest:
        assert len(manifest['pilots']) == 1 and manifest['pilots'][0]['tool'] == 'rapido'
        pilot = manifest['pilots'][0]
        with fixture.functions_server(manifest) as (origin, transport), fixture.session_client(
                origin, manifest['sessions']['user']) as employee, fixture.session_client(
                manifest['core_url'], manifest['sessions']['admin']) as admin:
            for operation in ('price', 'listing_before', 'listing_after', 'coupon'):
                directory = tmp_path / operation; directory.mkdir()
                standard, raw, expected = materials(operation)
                body = {key: pilot[key] for key in ('brand_id', 'application_id', 'shop_id')}
                body['standard'] = standard
                task = fixture.json_result(employee.post(fixture.PREFIX + '/rapido/tasks', json=body,
                    headers={'Idempotency-Key': 'node4-' + operation}), (201,))
                path = fixture.PREFIX + '/rapido/tasks/' + task['task_id']
                packet = {'task_id': task['task_id'], 'operation': operation,
                          'standard_sha256': task['standard_sha256'], 'collection_complete': True, **raw}
                if operation == 'coupon':
                    packet['platform_identity'] = {'version': 1, 'context_kind': 'MERCHANT_GLOBAL',
                        'source_url': 'https://innoadmin.innourl.cn/inno/bonus.php', 'subject_selector': '.login_brand',
                        'subject_count': 1, 'subject': 'SYNTHETIC MERCHANT', 'coupon_ids': ['123', '124'],
                        'expected_shop': {'internal_scope': pilot['shop_id'], 'code': 'SYNTHETIC-GG01',
                                          'native_id': 'synthetic-19507', 'name': 'SYNTHETIC SHOP'},
                        'coupon_shop_scope': 'UNKNOWN', 'coupon_brand_scope': 'UNKNOWN'}
                final = fixture.json_result(employee.post(path + '/captures', json=packet))
                if operation == 'coupon':
                    assert final['review_outcome'] == 'UNKNOWN'
                    original_rows = {row['key']: row for row in final['result']['records']}
                    assert set(original_rows) == {'123', '124'} and all(row['status'] == 'pending' for row in original_rows.values())
                    review = {'standard_sha256': task['standard_sha256'], 'capture_sha256': final['capture_sha256'],
                              'expected_revision': 0, 'reviews': [{'coupon_id': ident, 'status': 'passed', 'note': 'SYNTHETIC human decision'}
                                                                 for ident in ('123', '124')]}
                    final = fixture.json_result(employee.post(path + '/coupon-reviews', json=review))
                    assert final['coupon_review_revision'] == 1
                    for ident, saved in final['coupon_reviews'].items():
                        assert saved['status'] == 'passed'
                        assert saved['data'] == original_rows[ident]['data'] and saved['rules'] == original_rows[ident]['rules']
                    assert employee.post(path + '/coupon-reviews', json=review).status_code == 409
                verify_original_fields(operation, final['result'])
                assert final['review_outcome'] == expected
                assert final['review_result']['producer'] == 'FUNCTIONS'
                assert final['review_result']['result_sha256'] == digest(final['result'])
                assert final['file_archive']['state'] == 'VERIFIED'
                saved = {}
                for phase in ('inputs', 'output'):
                    item = final['file_archive'][phase]['files'][0]
                    content = download(employee, final, item)
                    saved[phase] = json.loads(content)
                    (directory / (phase + '.json')).write_bytes(content)
                assert saved['inputs']['operation'] == operation
                assert digest(saved['inputs']) == task['standard_sha256']
                assert saved['inputs']['files'] == standard['files']
                assert saved['output']['result'] == final['result']
                assert saved['output']['capture'] == packet
                for prefix, files in (('standard', standard['files']), ('capture', raw.get('files', {}))):
                    for role, value in files.items():
                        content = b64decode(value['base64']); (directory / (prefix + '-' + role + '.xlsx')).write_bytes(content)
                query = {key: pilot[key] for key in ('brand_id', 'application_id')}
                detail = fixture.json_result(admin.get('/api/core/v1/admin/review-collections/' + task['task_id'], params=query))
                assert detail['outcome'] == expected and detail['review_result'] == final['review_result']
                assert detail['timing'] == final['timing']
                for name, value in (('task-receipt.json', final), ('monitor-detail.json', detail), ('capture.json', packet)):
                    (directory / name).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
                records.append({'operation': operation, 'task_id': task['task_id'], 'outcome': expected,
                                'result_sha256': digest(final['result'])})
            summary = fixture.json_result(admin.get('/api/core/v1/admin/review-collections/summary', params=query))
            assert summary['total'] == summary['result_count'] == 4
            report = {'scope': 'SYNTHETIC_NODE_4_RAPIDO_BUSINESS_HTTP', 'execution_driver': 'MANUAL_HTTP_BUSINESS_API',
                      'worker_executed': False, 'installed_binary_executed': False, 'merchant_access': 'NOT_RUN',
                      'closure': 'NOT_VERIFIED', 'listing_before_processed_source': 'SYNTHETIC_MANUALLY_MAPPED_PROCESS',
                      'optional_auto_generation': 'NOT_RUN', 'samples': records, 'monitor_summary': summary}
            (tmp_path / 'node4-rapido-evidence.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
