"""Standard-file field checks; no extra ID/quantity standards are invented."""
import pytest
from biore_review.gift_names import parse_name_rules,compare_names
from biore_review.models import MappingInput
from biore_review.importer import mapped_entries
from biore_review.engine import compare_observation
from test_core import plan,obs,book


def gift(title,quantity=1,id='1022199532604'):
    return dict(gift_id=id,gift_sku_id='0',quantity=quantity,title=title)


def coupon_check(expected,actual):
    p=plan(modules=['coupon'],coupon_fields=['amount'],coupon_basis_confirmed=True,price_tolerance='10')
    p.entries[0].expected_coupons=[{'amount':expected}]
    coupons=[dict(coupon_id=str(123456+i),amount=amount,threshold='109',status='领取中',use_start=p.phase_start,use_end=p.phase_end) for i,amount in enumerate(actual)]
    return compare_observation(p,p.entries[0],'coupon',obs(module='coupon',data=dict(item_id='885297524864',total=len(coupons),enumeration_complete=True,coupons=coupons)))


def test_default_coupon_field_is_standard_amount():
    assert plan().coupon_fields==['amount']


@pytest.mark.parametrize('actual',[['22'],['22','22'],['22','22','22']])
def test_same_amount_is_pass_without_extra_id_count_requirement(actual):
    result=coupon_check('22',actual)
    assert result['status']=='PASS' and len(result['comparisons'])==len(actual)


@pytest.mark.parametrize('actual',[['23'],['21'],[],['22','24']])
def test_different_current_best_amount_is_recorded_not_price_tolerance(actual):
    result=coupon_check('22',actual)
    assert result['status']=='FAIL' and result['expected']=='22'


def test_explicit_zero_standard_and_no_coupon_is_pass():
    assert coupon_check('0',[])['status']=='PASS'


@pytest.mark.parametrize('text,quantity',[('洁颜油30ml*2',2),('洁颜油30ml×2',2),('洁颜油30mlX2',2),('卡套2个',2),('2个卡套',2),('小样鎏光10ml',None)])
def test_explicit_quantity_parsing_and_unspecified_count(text,quantity):
    assert parse_name_rules(text)[0]['quantity']==quantity


@pytest.mark.parametrize('text',['','随机小样','卡套或小样','任选一个','满2送卡套','洁颜油30ml*0','卡套2','卡套两份'])
def test_conditional_or_unclear_names_are_not_invented(text):
    with pytest.raises(ValueError):parse_name_rules(text)


def test_actual_names_compare_directly_to_original_file_without_id_aliases():
    rules=parse_name_rules('小样鎏光10ml+洁颜油30ml')
    result=compare_names(rules,[gift('【加赠赠品】碧柔鎏光防晒液10ml-款式随机发货单拍不发货'),gift('【加赠赠品】碧柔卸妆洁颜油30ml-款式随机发货',id='1047816953701')])
    assert result['status']=='PASS' and len(result['quantity_not_in_standard'])==2


def test_wrong_volume_or_missing_or_extra_gift_fails():
    rule=parse_name_rules('小样鎏光10ml')
    assert compare_names(rule,[gift('碧柔鎏光防晒液110ml')])['status']=='FAIL'
    assert compare_names(rule,[])['status']=='FAIL'
    assert compare_names(rule,[gift('碧柔鎏光防晒液10ml'),gift('卡套',id='930463612854')])['status']=='FAIL'


def test_explicit_quantity_must_match_but_unspecified_quantity_not_invented():
    assert compare_names(parse_name_rules('洁颜油30ml*2'),[gift('碧柔卸妆洁颜油30ml',1)])['status']=='FAIL'
    assert compare_names(parse_name_rules('洁颜油30ml*2'),[gift('碧柔卸妆洁颜油30ml',2)])['status']=='PASS'
    assert compare_names(parse_name_rules('卡套'),[gift('赞萌露比卡套1个',2)])['quantity_not_in_standard']==['卡套']


def test_ambiguous_actual_name_or_missing_title_stays_unknown():
    assert compare_names(parse_name_rules('卡套'),[gift('红卡套'),gift('蓝卡套',id='930463612854')])['status']=='UNKNOWN'
    with pytest.raises(ValueError):compare_names(parse_name_rules('卡套'),[gift('')])


def test_mapping_keeps_source_name_and_explicit_count_without_alias_input():
    b=book({'A2':{'type':'s','value':'885297524864'},'B2':{'type':'s','value':'5724392456314'},'C2':{'type':'s','value':'洁颜油30ml*2+小样鎏光10ml'}})
    mapping=MappingInput(artifact_id='fixture',sheet='现货',start_row=2,end_row=2,columns={'item_id':'A','sku_id':'B','gift':'C'},blank_discounts_zero=True,confirmed=True)
    row=mapped_entries(b,mapping)['entries'][0]
    assert row['expected_gifts'] is None and row['expected_gift_names']==[{'name':'洁颜油30ml','quantity':2},{'name':'小样鎏光10ml','quantity':None}]
    assert row['source']['cells']['gift']=='C2'


def test_named_gifts_still_require_fresh_correct_sku_and_activity_scope():
    p=plan(modules=['gift']);entry=p.entries[0];entry.expected_gift_names=parse_name_rules('卡套')
    data=dict(item_id=entry.item_id,sku_id=entry.sku_id,activity_type='item_sku_gift',scope_complete=True,activity_start=p.phase_start,activity_end=p.phase_end,gifts=[gift('赞萌露比卡套1个')])
    observation=obs(module='gift',data=data)
    assert compare_observation(p,entry,'gift',observation)['status']=='PASS'
    data['scope_complete']=False
    assert compare_observation(p,entry,'gift',observation)['status']=='UNKNOWN'
