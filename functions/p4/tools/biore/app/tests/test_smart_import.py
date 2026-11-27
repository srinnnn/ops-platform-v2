import pytest
from datetime import datetime,timezone
from pathlib import Path
from biore_review.smart_import import import_options,propose_period
from biore_review.workbook import preview,read_xlsx
from biore_review.models import MappingInput
from biore_review.importer import mapped_entries
from test_templates import fixture_blob

NOW=datetime(2026,10,22,tzinfo=timezone.utc)

def test_period_proposal_is_explicit_about_year_and_preserves_hours():
    p=propose_period('D11现货|10.20 20点-11.13',NOW)
    assert p['start']=='2026-10-20T20:00:00+08:00' and p['end']=='2026-11-13T23:59:59+08:00' and p['year_inferred']
    assert propose_period('活动|2025.12.29-1.2',NOW)['end'].startswith('2026-01-02')
    assert propose_period('商品列表',NOW) is None
    assert propose_period('活动|2.30-3.1',NOW) is None

def test_parallel_complete_blocks_require_choice_and_do_not_merge():
    block={'id':'left','start_row':2,'end_row':3,'item_rows':2,'columns':{'item_id':'A','sku_id':'B','activity_price':'C','target_price':'D'},'ambiguous_fields':[],'candidates':{},'reuse':None}
    other={**block,'id':'right','columns':{'item_id':'G','sku_id':'H','activity_price':'I','target_price':'J'}}
    result=import_options({'sheets':[{'name':'本期商品','hidden':False,'blocks':[block,other]}]},NOW)
    assert len(result['options'])==2 and result['recommended_id'] is None
    assert result['options'][0]['columns']['item_id']!=result['options'][1]['columns']['item_id']

def test_ambiguous_target_and_hidden_sheets_are_never_silently_selected():
    block={'id':'one','start_row':2,'end_row':3,'item_rows':2,'columns':{'item_id':'A','sku_id':'B','activity_price':'C'},'ambiguous_fields':['target_price'],'candidates':{'target_price':[{'column':'D'},{'column':'E'}]}}
    result=import_options({'sheets':[{'name':'visible','hidden':False,'blocks':[block]},{'name':'hidden','hidden':True,'blocks':[block]}]},NOW)
    assert len(result['options'])==1 and 'target_price' not in result['options'][0]['columns']
    assert result['options'][0]['ambiguous_fields']==['target_price']

def test_explicit_rows_only_freeze_the_selected_products_and_keep_source_rows():
    content,_=fixture_blob();book=read_xlsx(content);s=preview(book)['sheets'][0];b=s['blocks'][0]
    mapping=MappingInput(artifact_id='a'*64,sheet=s['name'],block_id=b['id'],start_row=b['start_row'],end_row=b['end_row'],columns=b['columns'],row_numbers=[2,5],blank_discounts_zero=True,confirmed=True)
    output=mapped_entries(book,mapping)
    assert [e['source']['row'] for e in output['entries']]==[2,5] and output['excluded']==[]
    for bad in [[],[5,2],[2,2],[1,2]]:
        with pytest.raises(ValueError):MappingInput(**{**mapping.model_dump(),'row_numbers':bad})

def test_sparse_product_preview_preserves_count_and_suggests_exact_rows():
    content,_=fixture_blob();book=read_xlsx(content);book['sheets'][0]['cells'].pop('A3')
    option=import_options(preview(book),NOW)['options'][0]
    assert option['item_rows']==19 and option['row_numbers']==[2,*range(4,22)]

def test_real_workbook_defaults_to_current_main_sku_block_not_configuration_sheet():
    path=Path(__file__).resolve().parents[2]/'碧柔机制- 10&11月最终版.xlsx'
    if not path.exists():pytest.skip('business workbook not distributed')
    result=import_options(preview(read_xlsx(path.read_bytes())),NOW)
    selected=next(o for o in result['options'] if o['id']==result['recommended_id'])
    assert 'D11现货' in selected['sheet'] and selected['columns']['item_id']=='I' and selected['columns']['sku_id']=='J'
    assert selected['columns']['target_price']=='AB' and 'display_price' not in selected['columns']
    assert selected['columns']['gift']=='AJ' and selected['item_rows']==100
    assert not any('玩法配置' in o['sheet'] for o in result['options'])

def test_reordered_headers_still_generate_necessary_field_proposal():
    content,_=fixture_blob(['item_id','sku_id','备注','target_price','gift','activity_price','coupon_discount','item_discount','official_discount'],52,'本期|10.20-11.13')
    result=import_options(preview(read_xlsx(content)),NOW);o=result['options'][0]
    assert result['recommended_id']==o['id'] and o['columns']['target_price']=='D' and o['start_row']==53
