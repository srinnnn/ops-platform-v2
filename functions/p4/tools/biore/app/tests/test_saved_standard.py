"""Saved business amounts are usable standards; unavailable formula checks stay UNKNOWN."""
from pathlib import Path

import pytest

from biore_review.engine import calculate, compare_observation, formula_check
from biore_review.importer import mapped_entries
from biore_review.models import Entry, MappingInput
from biore_review.smart_import import import_options
from biore_review.workbook import CannotVerify, FormulaEngine, preview, read_xlsx
from test_core import book
from test_seller_prices import common_plan, price_obs


def imported(value='79.8', typ='n', expression='=VLOOKUP(A2,[3]Sheet!A:I,9,0)'):
    b=book({'A1':{'type':'s','value':'商品ID'},'B1':{'type':'s','value':'实际到手价'},
            'A2':{'type':'s','value':'885297524864'},'B2':{'type':typ,'value':value,'formula':expression}})
    mapping=MappingInput(artifact_id='source',sheet='现货',start_row=2,end_row=2,
                         columns={'item_id':'A','target_price':'B'},blank_discounts_zero=True,confirmed=True)
    return b,Entry(**mapped_entries(b,mapping)['entries'][0])


def test_saved_target_is_not_missing_and_can_compare_without_claiming_formula_pass():
    b,e=imported()
    assert e.target_price=='79.80'
    saved=e.source['saved_formula_values']['target_price']
    assert saved['cell']=='B2' and saved['basis']=='excel_saved_value'
    assert calculate(e)['status']=='UNKNOWN'
    assert formula_check(e,{'source':b})['status']=='UNKNOWN'
    with pytest.raises(CannotVerify):FormulaEngine(b).cell('现货','B2')
    p=common_plan();e.sku_id=p.entries[0].sku_id
    r=compare_observation(p,e,'price',price_obs())
    assert r['status']=='PASS' and r['expected']=='79.80' and r['price_standard']==saved


@pytest.mark.parametrize('value,typ',[(None,'n'),('NaN','n'),('Infinity','n'),('-1','n'),('#REF!','e'),('abc','str'),('1','b')])
def test_invalid_or_missing_saved_amount_never_becomes_a_standard(value,typ):
    _,e=imported(value,typ)
    assert e.target_price is None and not e.source.get('saved_formula_values')
    assert 'B2读取失败' in e.source['field_issues']['target_price']
    p=common_plan();e.sku_id=p.entries[0].sku_id
    r=compare_observation(p,e,'price',price_obs())
    assert r['status']=='UNKNOWN' and '读取失败' in r['reason']


def test_supported_formula_mismatch_keeps_saved_standard_and_reports_formula_failure():
    b,e=imported('79.8',expression='=80-1')
    assert e.target_price=='79.80' and e.source['saved_formula_values']['target_price']['verification']=='mismatch'
    assert formula_check(e,{'source':b})['status']=='FAIL'


def test_original_problem_sku_imports_2950_without_modifying_business_workbook():
    path=Path(__file__).resolve().parents[2]/'碧柔机制- 10&11月最终版.xlsx'
    if not path.exists():pytest.skip('business workbook not distributed')
    b=read_xlsx(path.read_bytes());options=import_options(preview(b))
    block=next(o for o in options['options'] if 'D11现货' in o['sheet'] and o['columns'].get('sku_id')=='J')
    mapping=MappingInput(artifact_id='source',sheet=block['sheet'],block_id=block['block_id'],start_row=block['start_row'],end_row=block['end_row'],
                         columns=block['columns'],row_numbers=[22],blank_discounts_zero=True,confirmed=True)
    e=Entry(**mapped_entries(b,mapping)['entries'][0])
    assert (e.item_id,e.sku_id,e.target_price)==('881971844743','5888358718047','29.50')
    assert e.source['saved_formula_values']['target_price']['cell']=='AB22'
    assert e.expected_coupons[0]['amount']=='20.00'
    assert calculate(e)['status']=='UNKNOWN' and formula_check(e,{'source':b})['status']=='UNKNOWN'
