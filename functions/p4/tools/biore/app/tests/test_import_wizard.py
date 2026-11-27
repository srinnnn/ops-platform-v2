import copy
import io
import json
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook
from biore_review.api import create_app
from biore_review.models import PlanInput
from test_core import plan

UI={'Authorization':'Bearer token'}


def next_period_book(count=5,merged=False):
    w=Workbook();s=w.active;s.title='2028春季清单'
    for col,title in [('B','内部编号甲'),('F','内部编号乙'),('Z','方案金额甲'),('AA','方案金额乙'),('AF','随货礼遇')]:s[f'{col}3']=title
    for i in range(count):
        row=4+i;s[f'B{row}']=str(800000000000+i//2);s[f'F{row}']=str(6000000000000+i) if i<count-1 else None
        s[f'Z{row}']=99;s[f'AA{row}']=99;s[f'AF{row}']='春游折叠杯'
    if merged:s.merge_cells('B4:B5')
    rules=w.create_sheet('活动补充说明');rules['C1']='2028.4.1-2028.4.30';rules['D2']='备注“春季”满157元赠春游折叠杯'
    b=io.BytesIO();w.save(b);return b.getvalue()


@pytest.fixture
def client(tmp_path):
    app=create_app(tmp_path,'token',background=False,minimum_free=0)
    with TestClient(app) as c:yield c


def imported(c,**kw):
    r=c.post('/api/v1/import',headers=UI,files={'file':('new.xlsx',next_period_book(**kw))});assert r.status_code==200
    return r.json()


def mapping(f,**kw):
    body={'artifact_id':f['artifact_id'],'sheet':'2028春季清单','start_row':4,'end_row':8,'columns':{'item_id':'B','sku_id':'F','activity_price':'Z','target_price':'AA','gift':'AF'},'absent_fields':['official_discount','item_discount','coupon_discount'],'wizard_checked':True,'blank_discounts_zero':True,'blank_gifts_none':True,'calculation_confirmed':True,'confirmed':True}
    body.update(kw);return body


def test_unknown_headers_and_new_column_positions_can_be_sampled_and_imported(client):
    f=imported(client)
    assert {s['name'] for s in f['sheets']}=={'2028春季清单','活动补充说明'}
    assert not f['smart_import']['options']
    body=mapping(f)
    samples=client.post('/api/v1/mappings/column-samples',headers=UI,json={k:body[k] for k in ['artifact_id','sheet','start_row','end_row','columns']})
    assert samples.status_code==200 and samples.json()['columns']['gift'][0]['value']=='春游折叠杯'
    assert samples.json()['columns']['target_price'][0]['cell']=='AA4'
    r=client.post('/api/v1/mappings/preview',headers=UI,json=body).json()
    assert r['validation']['passed'] and len(r['entries'])==5
    assert r['entries'][-1]['sku_id'] is None and r['validation']['warnings']
    assert r['entries'][0]['source']['standard_absences']==body['absent_fields']
    assert r['entries'][0]['expected_coupons']==[{'amount':'0.00'}]


def test_unrecognized_discounts_and_gifts_do_not_implicitly_become_zero_or_no_gift(client):
    f=imported(client);body=mapping(f,absent_fields=[]);body['columns'].pop('gift')
    r=client.post('/api/v1/mappings/preview',headers=UI,json=body).json()
    assert not r['validation']['passed'] and r['entries'][0]['expected_gift_names'] is None
    assert r['entries'][0]['expected_coupons']==[] and not r['entries'][0]['discounts']
    assert client.post('/api/v1/mappings',headers=UI,json=body).status_code==400
    body['absent_fields']=['official_discount','item_discount','coupon_discount','gift']
    r=client.post('/api/v1/mappings/preview',headers=UI,json=body).json()
    assert r['validation']['passed'] and r['entries'][0]['expected_gift_names']==[]
    assert r['entries'][0]['source']['gift_absence_confirmed']


def test_wrong_money_column_is_rejected_before_freezing(client):
    f=imported(client);body=mapping(f);body['columns']['activity_price']='AF'
    r=client.post('/api/v1/mappings/preview',headers=UI,json=body).json()
    assert not r['validation']['passed'] and any('活动价列没有读到有效金额' in e for e in r['validation']['errors'])
    assert client.post('/api/v1/mappings',headers=UI,json=body).status_code==400


@pytest.mark.parametrize('column',['XFE','123','A1'])
def test_invalid_column_letters_are_rejected_without_guessing(client,column):
    f=imported(client);body=mapping(f);body['columns']['activity_price']=column
    assert client.post('/api/v1/mappings/preview',headers=UI,json=body).status_code==422


def test_explicit_absence_cannot_override_a_mapped_column(client):
    f=imported(client);body=mapping(f);body['absent_fields'].append('gift')
    assert client.post('/api/v1/mappings/preview',headers=UI,json=body).status_code==422


def test_manual_range_preserves_only_explicit_vertical_merged_item_ids(client):
    f=imported(client,merged=True);r=client.post('/api/v1/mappings/preview',headers=UI,json=mapping(f)).json()
    assert len(r['entries'])==5 and not r['excluded']
    assert r['entries'][0]['item_id']==r['entries'][1]['item_id']
    assert r['entries'][1]['source']['inherited_cells']['item_id']['from']=='B4'


def test_new_rules_sheet_name_can_be_explicitly_selected_and_frozen(client):
    f=imported(client)
    body={'artifact_ids':[f['artifact_id']],'phase':'2028春季清单','phase_start':'2028-04-01T00:00:00+08:00','phase_end':'2028-04-30T23:59:59+08:00'}
    assert client.post('/api/v1/gift-standards/preview',headers=UI,json=body).json()['rules']==[]
    body['sources']=[{'artifact_id':f['artifact_id'],'sheet':'活动补充说明'}]
    r=client.post('/api/v1/gift-standards/preview',headers=UI,json=body).json()
    assert len(r['rules'])==1 and r['rules'][0]['gifts'][0]['name']=='春游折叠杯'
    p=plan(modules=['gift'],gift_channel_mode='rules_separate_v2',phase=body['phase'],phase_start=body['phase_start'],phase_end=body['phase_end'],artifact_ids=body['artifact_ids'],gift_rule_sources=body['sources'],gift_rule_standards=r['rules'])
    assert client.post('/api/v1/plans',headers=UI,json=p.model_dump()).status_code==200
    p.gift_rule_sources=[]
    assert client.post('/api/v1/plans',headers=UI,json=p.model_dump()).status_code==400
    body['sources']=[{'artifact_id':f['artifact_id'],'sheet':'不存在的工作表'}]
    assert client.post('/api/v1/gift-standards/preview',headers=UI,json=body).status_code==400


def test_absence_provenance_cannot_be_changed_when_freezing(client):
    f=imported(client);saved=client.post('/api/v1/mappings',headers=UI,json=mapping(f)).json()
    p=plan(modules=['gift'],artifact_ids=[f['artifact_id']],mapping_id=saved['id'],entries=saved['entries'])
    assert client.post('/api/v1/plans',headers=UI,json=p.model_dump()).status_code==200
    p.entries[0].source['standard_absences']=[]
    assert client.post('/api/v1/plans',headers=UI,json=p.model_dump()).status_code==400


def test_duplicate_sku_is_reported_in_validation_not_silently_dropped(client):
    f=imported(client);body=mapping(f);body['columns']['sku_id']='B'
    r=client.post('/api/v1/mappings/preview',headers=UI,json=body).json()
    assert not r['validation']['passed'] and len(r['entries'])==5
    assert any('重复' in x for x in r['validation']['errors'])
