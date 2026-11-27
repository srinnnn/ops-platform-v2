from copy import deepcopy
from pathlib import Path
from decimal import Decimal
import io

import pytest
from openpyxl import load_workbook
from biore_review.api import create_app
from biore_review.engine import calculate, compare_observation, formula_check
from biore_review.gift_names import parse_name_rules,compare_names
from biore_review.importer import mapped_entries
from biore_review.models import Entry,MappingInput
from biore_review.smart_import import import_options
from biore_review.workbook import read_xlsx,preview
from test_core import book,plan,obs
from test_templates import fixture_blob


def mapping(cells,**changes):
    b=book(cells)
    args=dict(artifact_id='source',sheet='现货',start_row=2,end_row=2,columns={'item_id':'A','sku_id':'B','activity_price':'C','target_price':'D','official_discount':'E','item_discount':'F','coupon_discount':'G','gift':'H'},confirmed=True,blank_discounts_zero=True,calculation_confirmed=True)
    args.update(changes)
    return b,mapped_entries(b,MappingInput(**args))


def row():
    return {a+'2':{'type':'n','value':v} for a,v in {'A':'885297524864','B':'5724392456314','C':'109','D':'79.8','E':'17','F':'.2','G':'12'}.items()}


@pytest.mark.parametrize('key,address,value',[('item_id','A2','885297524864'),('sku_id','B2','5724392456314'),('gift','H2','洁颜油30ml*2')])
def test_valid_saved_identity_or_gift_formula_is_retained_and_formula_stays_unknown(key,address,value):
    cells=row();cells[address]={'type':'str','value':value,'formula':'=VLOOKUP(A2,[3]Sheet!A:I,9,0)'}
    b,r=mapping(cells);e=Entry(**r['entries'][0])
    assert (e.expected_gift_names[0]['quantity'] if key=='gift' else getattr(e,key))==(2 if key=='gift' else value)
    assert formula_check(e,{'source':b})['status']=='UNKNOWN'
    assert calculate(e)['status']=='PASS' # Arithmetic is distinct from the workbook's formula dependencies.


def test_failed_discount_is_never_a_confirmed_blank_zero_or_a_different_stock_coupon():
    cells=row();cells['G2']={'type':'e','value':'#N/A','formula':'=VLOOKUP(A2,[3]Sheet!A:I,9,0)'}
    _,r=mapping(cells);e=Entry(**r['entries'][0])
    assert calculate(e)['status']=='UNKNOWN'
    p=plan(modules=['stock'],stock_remaining=100)
    c={'coupon_id':'123456','amount':'99','threshold':'100','total':1000,'claimed':1,'use_start':p.phase_start,'use_end':p.phase_end,'claim_start':p.phase_start,'claim_end':p.phase_end}
    result=compare_observation(p,e,'stock',obs(module='stock',data={'item_id':e.item_id,'coupons':[c],'total':1,'enumeration_complete':True}))
    assert result['status']=='UNKNOWN' and 'G2' in result['reason']


def test_confirmed_blank_zero_and_unmapped_column_are_different():
    cells=row();cells.pop('F2');cells['D2']['value']='80'
    _,r=mapping(cells);assert calculate(Entry(**r['entries'][0]))['status']=='PASS'
    cols={'item_id':'A','activity_price':'C','target_price':'D','official_discount':'E','coupon_discount':'G'}
    _,r=mapping(cells,columns=cols);assert calculate(Entry(**r['entries'][0]))['status']=='UNKNOWN'


def test_confirmed_blank_coupon_is_an_explicit_zero_standard_not_missing_rule():
    cells=row();cells.pop('G2');cells['D2']['value']='91.8'
    _,r=mapping(cells);e=Entry(**r['entries'][0])
    assert e.expected_coupons==[{'amount':'0.00'}] and calculate(e)['status']=='PASS'
    p=plan(modules=['coupon','stock'],coupon_basis_confirmed=True,stock_remaining=100)
    o=obs(module='coupon',data={'item_id':e.item_id,'coupons':[],'total':0,'enumeration_complete':True})
    assert compare_observation(p,e,'coupon',o)['status']=='PASS'
    assert compare_observation(p,e,'stock',o)['status']=='NOT_APPLICABLE'


def test_non_formula_invalid_amount_keeps_cell_reason_instead_of_becoming_blank():
    cells=row();cells['D2']={'type':'s','value':'待定'}
    _,r=mapping(cells);e=Entry(**r['entries'][0])
    assert e.target_price is None and 'D2读取失败' in e.source['field_issues']['target_price']


def test_excel_rounding_boundary_is_not_misreported_as_a_definite_formula_error():
    cells=row();cells['F2']['value']='0.200000000000003';cells['G2']={'type':'n','value':'12','formula':'=ROUNDDOWN(C2-E2-F2-D2,0)'}
    b,r=mapping(cells);e=Entry(**r['entries'][0])
    assert e.expected_coupons[0]['amount']=='12.00' and e.target_price=='79.80'
    checked=formula_check(e,{'source':b})
    assert checked['status']=='UNKNOWN' and '浮点精度边界' in checked['issues'][0]['reason']
    assert calculate(e)['status']=='PASS'


def test_zero_total_is_exhausted_not_missing_and_bad_counts_stay_unknown():
    p=plan(modules=['stock'],stock_remaining=100)
    c={'coupon_id':'123456','amount':'12','threshold':'109','total':0,'claimed':0,'use_start':p.phase_start,'use_end':p.phase_end,'claim_start':p.phase_start,'claim_end':p.phase_end}
    o=obs(module='stock',data={'item_id':p.entries[0].item_id,'coupons':[c],'total':1,'enumeration_complete':True})
    r=compare_observation(p,p.entries[0],'stock',o)
    assert r['status']=='FAIL' and r['coupons'][0]['availability']=='EXHAUSTED' and r['coupons'][0]['remaining']==0
    for bad in [True,'0',-.1]:
        c['total']=bad
        assert compare_observation(p,p.entries[0],'stock',o)['status']=='UNKNOWN'


def test_pack_size_preserved_without_inventing_gift_quantity():
    rules=parse_name_rules('湿敷棉40片/包')
    assert rules==[{'name':'湿敷棉40片/包','quantity':None}]
    gift={'gift_id':'123456','quantity':1,'title':'碧柔湿敷棉40片'}
    assert compare_names(rules,[gift])['status']=='PASS'
    gift['title']='碧柔湿敷棉20片'
    assert compare_names(rules,[gift])['status']=='FAIL'
    assert parse_name_rules('湿敷棉40片/包*2')[0]['quantity']==2
    with pytest.raises(ValueError):parse_name_rules('湿敷棉/卡套')
    assert compare_names(parse_name_rules('洁颜油10.0ml'),[{'gift_id':'123456','quantity':1,'title':'洁颜油10ml'}])['status']=='PASS'


def test_confirmed_blank_gift_is_none_but_failed_or_unmapped_gift_is_never_none():
    cells=row()
    _,r=mapping(cells,blank_gifts_none=True)
    assert r['entries'][0]['expected_gift_names']==[] and r['entries'][0]['source']['blank_gifts_none_confirmed']
    _,r=mapping(cells)
    assert r['entries'][0]['expected_gift_names'] is None
    cells['H2']={'type':'e','value':'#REF!','formula':'=[3]Sheet!A1'}
    _,r=mapping(cells,blank_gifts_none=True)
    assert r['entries'][0]['expected_gift_names'] is None and 'gift' in r['entries'][0]['source']['field_issues']
    _,r=mapping(cells,blank_gifts_none=True,columns={'item_id':'A'})
    assert r['entries'][0]['expected_gift_names'] is None


def test_formula_product_ids_are_in_scope_including_explicit_merged_ids():
    b,_=mapping(row())
    b['sheets'][0]['cells'].update({'A1':{'type':'s','value':'商品ID'},'B1':{'type':'s','value':'SKU ID'},'D1':{'type':'s','value':'实际到手价'}})
    b['sheets'][0]['cells']['A2']['formula']='=VLOOKUP(B2,[3]Sheet!A:I,9,0)'
    blocks=preview(b)['sheets'][0]['blocks']
    assert len(blocks)==1 and blocks[0]['item_rows']==1
    s=b['sheets'][0];s['merges']=['A2:A3'];s['cells']['B3']={'type':'str','value':'5724392456315'};s['cells']['D3']={'type':'n','value':'79.8'}
    block=preview(b)['sheets'][0]['blocks'][0]
    m=MappingInput(artifact_id='source',sheet='现货',block_id=block['id'],start_row=2,end_row=3,columns={'item_id':'A','sku_id':'B','target_price':'D'},confirmed=True)
    imported=mapped_entries(b,m)
    assert imported['excluded']==[] and [e['item_id'] for e in imported['entries']]==['885297524864']*2
    assert imported['entries'][1]['source']['inherited_cells']['item_id']['from']=='A2'


def test_more_than_15_numeric_id_digits_never_silently_round_but_text_is_retained():
    cells=row();cells['B2']={'type':'n','value':'1234567890123456'}
    _,r=mapping(cells);assert r['entries'][0]['sku_id'] is None
    cells['B2']['type']='str'
    _,r=mapping(cells);assert r['entries'][0]['sku_id']=='1234567890123456'


def test_freezing_cannot_overwrite_mapped_target_and_old_readers_cannot_run(tmp_path):
    s=create_app(tmp_path,background=False,minimum_free=0).state.service
    blob,_=fixture_blob();imported=s.import_file(blob,'source.xlsx');o=imported['smart_import']['options'][0]
    m=s.mapping(MappingInput(artifact_id=imported['artifact_id'],sheet=o['sheet'],block_id=o['block_id'],start_row=o['start_row'],end_row=o['end_row'],columns=o['columns'],row_numbers=[2],confirmed=True,blank_discounts_zero=True),save=True)
    p=plan(entries=m['entries'],artifact_ids=[imported['artifact_id']],mapping_id=m['id'])
    changed=p.model_copy(deep=True);changed.entries[0].target_price='0'
    with pytest.raises(ValueError,match='覆盖表格标准'):s.plan(changed)
    frozen=s.plan(p);legacy=deepcopy(frozen);legacy['entries'][0]['source'].pop('reader_version')
    s.store.put('plan',frozen['id'],legacy,'TEST_LEGACY')
    with pytest.raises(ValueError,match='旧字段读取'):s.start(frozen['id'])
    assert s.store.get('plan',frozen['id'])==legacy and s.store.list('run')==[]


def test_all_real_main_blocks_keep_original_saved_money_and_independent_reader_agrees():
    root=Path(__file__).resolve().parents[2];paths=[p for p in root.glob('*.xlsx') if not p.name.startswith('~$')]
    if not paths:pytest.skip('business workbook not distributed')
    rows_checked=0
    for path in paths:
        content=path.read_bytes();b=read_xlsx(content);independent=load_workbook(io.BytesIO(content),data_only=True,read_only=True)
        for o in import_options(preview(b))['options']:
            if not o['columns'].get('target_price'):continue
            r=mapped_entries(b,MappingInput(artifact_id='source',sheet=o['sheet'],block_id=o['block_id'],start_row=o['start_row'],end_row=o['end_row'],columns=o['columns'],blank_discounts_zero=True,confirmed=True))
            for e in r['entries']:
                for key in ['target_price','activity_price']:
                    if key not in e['source']['cells']:continue
                    raw=independent[o['sheet']][e['source']['cells'][key]].value
                    if raw is not None and not str(raw).startswith('#'):
                        assert e[key] is not None and abs(Decimal(str(raw))-Decimal(e[key]))<=Decimal('.005'),(path.name,o['sheet'],e['source']['row'],key)
                rows_checked+=1
        independent.close()
    assert rows_checked>=400
