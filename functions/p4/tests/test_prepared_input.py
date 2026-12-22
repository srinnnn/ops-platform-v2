"""Synthetic prepared execution preserves full parsing and rejects altered bindings."""
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timedelta
from hashlib import sha256
import io
import json
from time import monotonic, sleep

from fastapi.testclient import TestClient
import httpx
from openpyxl import Workbook
import pytest

from p4.tools.anf.anf.app import create_review_app
from p4.tools.anf.anf.domain import Activity, SHANGHAI, ReviewError, store_for_brand
from p4.tools.anf.anf.pioneer import ProductPage
from p4.tools.anf.anf.prepared_input import build_prepared_input, validate_prepared_input
from p4.tools.anf.anf.service import Settings
from p4.tools.anf.anf.workbooks import read_selected_sheets
from p4.pilot_worker import run_af_hco_review_assignment


def source(tmp_path, brand='ANF'):
    book = Workbook(); sheet = book.active; sheet.title = 'current'
    sheet.append(['Brand', 'Price Flag', '商品编号', 'sale专区'])
    sheet.append([brand, 'RL', '0001', None]); sheet.append([brand, 'RL', '0002', 'Y-新增'])
    sheet.append([brand, 'RL', '0002', 'Y-新增'])
    sheet.row_dimensions[4].hidden = True
    baseline = book.create_sheet('baseline')
    baseline.append(['Brand', 'Price Flag', '商品编号']); baseline.append([brand, 'RL', '0001'])
    output = io.BytesIO(); book.save(output); path = tmp_path / 'synthetic.xlsx'; path.write_bytes(output.getvalue())
    task = dict(task_id='synthetic-task', employee_id='synthetic-employee',
                brand_id=('a' if brand == 'ANF' else 'b')*32, application_id='p4-anf-hco-review',
                shop_id={'ANF':'ANF0S01','HCO':'HCO0S01'}[brand], brand=brand,
                standard_sha256=sha256(output.getvalue()).hexdigest(),
                parameters=dict(activity_id='P123', sheets=['current'], baseline_sheet='baseline',
                                filters=[], product_source='DATA_QUERY'))
    parsed = read_selected_sheets(path, ['current', 'baseline'], brand, ['current'])
    prepared = build_prepared_input(task, parsed)
    task['prepared_input_sha256'] = prepared['sha256']
    return task, prepared, parsed, output.getvalue()


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
def test_roundtrip_keeps_duplicates_hidden_rows_and_additive_input(tmp_path, brand):
    task, prepared, parsed, _ = source(tmp_path, brand)
    assert validate_prepared_input(prepared, task) == [replace(row, brand_rows=0) for row in parsed]
    assert prepared['sheets'][0]['codes'] == ['0001', '0002', '0002']
    assert prepared['sheets'][0]['new_codes'] == ['0002', '0002']


@pytest.mark.parametrize('filters', [[], [dict(sheet_name='current', price_flags=[], columns=[])]])
def test_two_column_input_and_unfiltered_prices_preserve_the_v1_employee_contract(tmp_path, filters):
    task, _, _, _ = source(tmp_path)
    task.pop('prepared_input_sha256')
    task['parameters'].update(baseline_sheet=None, filters=filters)
    book = Workbook()
    sheet = book.active
    sheet.title = 'current'
    sheet.append(['Brand', 'KIC', '生效时间'])
    sheet.append(['ANF', '0001', '12.17-12.25'])
    path = tmp_path / 'minimal.xlsx'
    book.save(path)
    task['standard_sha256'] = sha256(path.read_bytes()).hexdigest()
    parsed = read_selected_sheets(path, ['current'])
    assert parsed[0].brand_rows == 1 and parsed[0].periods == ('12.17-12.25',)
    prepared = build_prepared_input(task, parsed)
    assert prepared['sheets'] == [dict(sheet_name='current', data_rows=1, codes=['0001'], new_codes=None,
                                       price_flags=[], applied_filters=[])]
    assert validate_prepared_input(prepared, task)[0].price_flags == ()
    task['parameters']['filters'] = [dict(sheet_name='current', price_flags=['RL'], columns=[])]
    with pytest.raises(ReviewError):
        build_prepared_input(task, parsed)


@pytest.mark.parametrize('field', ['task_id', 'employee_id', 'brand_id', 'application_id', 'shop_id', 'brand', 'standard_sha256', 'parameters'])
def test_wrong_binding_rejected_even_with_rehashed_payload(tmp_path, field):
    task, prepared, _, _ = source(tmp_path)
    changed = deepcopy(prepared)
    changed['binding'][field] = {'activity_id': 'P999'} if field == 'parameters' else 'wrong'
    changed['sha256'] = sha256(json.dumps({k:v for k,v in changed.items() if k!='sha256'},
        ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    with pytest.raises(ReviewError): validate_prepared_input(changed, task)


def test_modified_codes_wrong_rule_or_pinned_digest_rejected(tmp_path):
    task, prepared, _, _ = source(tmp_path)
    for field, value in [('sha256','f'*64), ('rule_version','wrong'), ('schema_version',True)]:
        changed = deepcopy(prepared); changed[field] = value
        with pytest.raises(ReviewError): validate_prepared_input(changed, task)
    changed = deepcopy(prepared); changed['sheets'][0]['codes'].append('9999')
    with pytest.raises(ReviewError): validate_prepared_input(changed, task)
    changed_task = dict(task, prepared_input_sha256='f'*64)
    with pytest.raises(ReviewError): validate_prepared_input(prepared, changed_task)


class Browser:
    codes = ('0001', '0002')
    def __init__(self, profile): self.evidence = []; self.product_progress = {}; self.stage = 'synthetic'
    def begin(self, *args): pass
    def set_brand(self, brand): self.brand = brand
    def collect_products(self, aid, progress, source, on_page):
        at = datetime.now(SHANGHAI); store = store_for_brand(self.brand)
        on_page(ProductPage(1, len(self.codes), self.codes, source, 'a'*64, 0, at.isoformat(), aid, store))
        return Activity(aid,'Synthetic','生效中',at-timedelta(hours=1),at+timedelta(hours=1),'sale',(store,)), list(self.codes)
    def collect_activities(self, *args): return []
    def close_review_control(self): pass
    def close(self): pass


@pytest.mark.parametrize('brand', ['ANF', 'HCO'])
@pytest.mark.parametrize('mismatch', [False, True])
def test_authenticated_import_executes_without_original_and_archives_output(tmp_path, monkeypatch, brand, mismatch):
    task, prepared, _, original = source(tmp_path, brand)
    from p4.tools.anf.anf import app as app_module
    monkeypatch.setattr(app_module, 'configured_signers', lambda: {brand.lower():(task['brand_id'],'synthetic-key',b'x'*32)})
    class SelectedBrowser(Browser):
        codes = ('0001', '0003') if mismatch else ('0001', '0002')
    app = create_review_app(Settings(tmp_path/'data',tmp_path/'profile',tmp_path/'runs'), SelectedBrowser, archive_token='synthetic-token')
    headers={'Authorization':'Bearer synthetic-token'}
    proof=dict(task_id=task['task_id'], execution_id='synthetic-execution', brand_id=task['brand_id'],
               application_id=task['application_id'],store_id=task['shop_id'],resource_id='synthetic-resource',
               resource_generation=1,lease_id='synthetic-lease',fencing_token=1,input_sha256=task['standard_sha256'])
    with TestClient(app) as client:
        body=dict(prepared_input=prepared,task=task)
        assert client.post('/api/prepared-workbooks',json=body).status_code == 401
        unpinned=dict(task); unpinned.pop('prepared_input_sha256')
        assert client.post('/api/prepared-workbooks',json=dict(prepared_input=prepared,task=unpinned),headers=headers).status_code == 422
        imported=client.post('/api/prepared-workbooks',json=body,headers=headers)
        assert imported.status_code == 200, imported.text
        wid=imported.json()['workbook_id']
        standard=client.get('/api/p4-standards/'+wid).json()
        assert standard['standard_sha256'] == task['standard_sha256']
        assert standard['prepared_input_sha256'] == prepared['sha256']
        assert client.get('/api/p4-archive/workbooks/'+wid,headers=headers).status_code == 404
        assert not list((tmp_path/'data').rglob('*.xlsx'))
        request=dict(task['parameters'],workbook_id=wid,brand=brand,p4_execution=proof)
        wrong=dict(request,activity_id='P999')
        assert client.post('/api/reviews',json=wrong,headers=headers).status_code == 422
        wrong=dict(request,p4_execution=dict(proof,task_id='wrong'))
        assert client.post('/api/reviews',json=wrong,headers=headers).status_code == 422
        created=client.post('/api/reviews',json=request,headers=headers)
        assert created.status_code == 202, created.text
        rid=created.json()['review_id']; deadline=monotonic()+5
        while True:
            result=client.get('/api/reviews/'+rid).json()
            if result['state'] not in ('PENDING','RUNNING') or monotonic()>deadline: break
            sleep(.01)
        assert result['state']=='COMPLETED',result
        assert result['prepared_input_sha256']==task['prepared_input_sha256']
        assert result['product_check']['status']==('MISMATCH' if mismatch else 'MATCH')
        assert result['product_check']['sheets'][0]['file_data_rows']==3
        assert result['conflict_check']['status']=='CLEAR'
        archive=client.get('/api/p4-archive/runs/'+rid,headers=headers,params=dict(workbook_id=wid,
            brand=brand,activity_id='P123',standard_sha256=task['standard_sha256']))
        assert archive.status_code==200,archive.text
        assert len(archive.json()['files'])==2
        # The original-workbook execution must produce the same business conclusion.
        legacy=client.post('/api/workbooks',files={'file':('synthetic.xlsx',original)}).json()
        legacy_request=dict(task['parameters'],workbook_id=legacy['workbook_id'],brand=brand)
        created=client.post('/api/reviews',json=legacy_request)
        assert created.status_code==202,created.text
        legacy_id=created.json()['review_id']; deadline=monotonic()+5
        while True:
            old=client.get('/api/reviews/'+legacy_id).json()
            if old['state'] not in ('PENDING','RUNNING') or monotonic()>deadline: break
            sleep(.01)
        assert old['state']=='COMPLETED',old
        assert old['product_check']['sheets']==result['product_check']['sheets']
        assert old['conflict_check']['status']==result['conflict_check']['status']


def test_worker_selects_prepared_path_and_rejects_digest_before_execution(tmp_path):
    task, prepared, _, _ = source(tmp_path)
    task.update(execution_contract='af-hco-review-v1',operation='activity_review',tool='anf',execution_id='synthetic-execution')
    assignment=dict(task_id=task['task_id'],execution_id=task['execution_id'],lease_id='synthetic-lease',fencing_token=1,
                    task_type='review',brand_id=task['brand_id'],application_id=task['application_id'],
                    payload_ref=task['task_id'],execution_target='EMPLOYEE_AGENT')
    calls=[]
    def remote(request):
        calls.append(request.url.path)
        if request.url.path.endswith('/input'): return httpx.Response(200,json=task)
        if request.url.path.endswith('/input/prepared'): return httpx.Response(200,json=prepared)
        raise AssertionError('Unexpected original request '+request.url.path)
    def local(request):
        calls.append(request.url.path)
        if request.url.path=='/api/prepared-workbooks':
            return httpx.Response(200,json=dict(workbook_id='a'*32,sha256=task['standard_sha256'],prepared_input_sha256=prepared['sha256']))
        if request.url.path.startswith('/api/p4-standards/'):
            return httpx.Response(200,json=dict(standard_sha256=task['standard_sha256'],prepared_input_sha256='f'*64))
        raise AssertionError('Unexpected local request '+request.url.path)
    with httpx.Client(base_url='https://synthetic.invalid',transport=httpx.MockTransport(remote)) as r, \
            httpx.Client(base_url='http://127.0.0.1',transport=httpx.MockTransport(local)) as l:
        with pytest.raises(ValueError,match='ANF_PREPARED_INPUT_CHANGED'):
            run_af_hco_review_assignment(r,l,assignment,verify_lease=lambda:None,journal=tmp_path/'journal.json')
    assert '/api/prepared-workbooks' in calls
    assert not any(path.endswith('/input/content') or path=='/api/workbooks' for path in calls)
