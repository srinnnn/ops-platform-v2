"""合成主体与范围事实，不能替代真实商家认证。"""
from copy import deepcopy
import json

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from p4 import brand_review
from p4.pilot import create_pilot_app
from p4.pilot_state import review_projection

SCOPE = {'tool':'rapido','brand':'RAPIDO','brand_id':'rapido','application_id':'p4-rapido-review',
         'shop_id':'sit-rapido-review','merchant_subject':'三星法绅',
         'external_shop':{'code':'GG01','native_id':'19507','name':'微信小程序RD BP'}}
BINDING = brand_review.configured_collector_identity(SCOPE, SCOPE['shop_id'])
TASK = {'task_id':'task','execution_id':'exec','tool':'rapido','operation':'coupon','shop_id':SCOPE['shop_id'],
        'brand_id':'rapido','application_id':SCOPE['application_id'],'employee_id':'user',
        'standard_sha256':'a'*64,'parameters':{'coupon_ids':['C1']},'collector_identity_config':BINDING}
IDENTITY = {'version':1,'context_kind':'MERCHANT_GLOBAL','source_url':'https://innoadmin.innourl.cn/inno/bonus.php?type_id=C1',
            'subject_selector':'.login_brand','subject_count':1,'subject':'三星法绅','coupon_ids':['C1'],
            'expected_shop':BINDING['expected_shop'],'coupon_shop_scope':'UNKNOWN','coupon_brand_scope':'UNKNOWN'}


def test_observation_preserves_unknown_shop_and_brand():
    facts = brand_review.collector_identity_facts(TASK, {'platform_identity':IDENTITY})
    assert facts == {'identity_source':'COLLECTOR_OBSERVED','context_kind':'MERCHANT_GLOBAL',
                     'coupon_shop_scope':'UNKNOWN','coupon_brand_scope':'UNKNOWN'}


@pytest.mark.parametrize('key,value', [
    ('subject','other synthetic merchant'), ('subject_count',2), ('subject_count',True),
    ('source_url','https://synthetic.invalid/inno/bonus.php'), ('source_url','https://innoadmin.innourl.cn/inno2/'),
    ('source_url','https://[invalid'), ('subject_selector','.current_shop'), ('coupon_ids',['other']),
    ('coupon_ids',['C1','C1']), ('coupon_shop_scope','VERIFIED'), ('coupon_brand_scope','190'),
    ('expected_shop',{'internal_scope':'sit-rapido-review','code':'GG01','native_id':'self-asserted','name':'synthetic'})])
def test_identity_mismatch_is_rejected(key, value):
    identity = deepcopy(IDENTITY); identity[key] = value
    with pytest.raises(HTTPException) as caught:
        brand_review.collector_identity_facts(TASK, {'platform_identity':identity})
    assert caught.value.status_code == 409


def test_missing_identity_or_configuration_is_rejected():
    with pytest.raises(HTTPException) as caught:
        brand_review.collector_identity_facts(TASK, {})
    assert caught.value.status_code == 422
    historical = {k:v for k,v in TASK.items() if k != 'collector_identity_config'}
    with pytest.raises(HTTPException) as caught:
        brand_review.collector_identity_facts(historical, {'platform_identity':IDENTITY})
    assert caught.value.status_code == 503


def test_expected_identity_is_bound_to_original_standard():
    frozen = {'collector_identity_config':deepcopy(BINDING)}
    assert brand_review.require_collector_identity_binding(TASK, frozen) == BINDING
    frozen['collector_identity_config']['expected_shop']['code'] = 'changed'
    with pytest.raises(HTTPException) as caught:
        brand_review.require_collector_identity_binding(TASK, frozen)
    assert caught.value.status_code == 409


def test_context_without_configuration_refuses_before_original_read(tmp_path):
    app = create_pilot_app(tmp_path, object(), [SCOPE])
    task = {k:v for k,v in TASK.items() if k != 'collector_identity_config'}
    app.state.pilot.require_tool = lambda *args: task
    app.state.pilot.leased = lambda *args: task
    def unexpected(*args):
        raise AssertionError('no input read before identity configuration')
    app.state.brand_reviews.load = unexpected
    with TestClient(app) as client:
        response = client.get('/api/p4/v1/rapido/tasks/task/collector-context')
    assert response.status_code == 503
    assert response.json()['detail'] == 'COLLECTOR_IDENTITY_NOT_CONFIGURED'


def test_capture_without_identity_never_computes(tmp_path, monkeypatch):
    app = create_pilot_app(tmp_path, object(), [SCOPE])
    app.state.pilot.require_tool = lambda *args: TASK
    app.state.pilot.leased = lambda *args: TASK
    app.state.brand_reviews.load = lambda task: ({'collector_identity_config':BINDING}, {})
    def unexpected(*args):
        raise AssertionError('no engine call without identity')
    monkeypatch.setattr(brand_review, 'engine', unexpected)
    body = {'task_id':'task','operation':'coupon','standard_sha256':'a'*64,'collection_complete':True,
            'records':[{'url':'https://innoadmin.innourl.cn/inno/bonus.php?type_id=C1'}]}
    with TestClient(app) as client:
        response = client.post('/api/p4/v1/rapido/tasks/task/collector-captures', json=body)
    assert response.status_code == 422
    assert response.json()['detail'] == 'COLLECTOR_IDENTITY_REQUIRED'


def test_public_projection_omits_raw_identity_and_keeps_history_unknown():
    collection = {'state':'COMPLETE','complete':True,'recordCount':1,'fileCount':0,
                  'identity_source':'COLLECTOR_OBSERVED','context_kind':'MERCHANT_GLOBAL',
                  'coupon_shop_scope':'VERIFIED','coupon_brand_scope':'190',
                  'subject':'PRIVATE_SYNTHETIC','source_url':'PRIVATE_SYNTHETIC','selector':'PRIVATE_SYNTHETIC'}
    projected = review_projection({**TASK,'collection':collection})['collection']
    assert projected['identity_source'] == 'COLLECTOR_OBSERVED'
    assert projected['coupon_shop_scope'] == projected['coupon_brand_scope'] == 'UNKNOWN'
    assert 'PRIVATE_SYNTHETIC' not in json.dumps(projected)
    historical = {k:v for k,v in TASK.items() if k != 'collector_identity_config'}
    projected = review_projection({**historical,'collection':collection})['collection']
    assert projected['identity_source'] == projected['context_kind'] == 'UNKNOWN'
