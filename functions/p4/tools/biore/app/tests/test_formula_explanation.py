from biore_review.engine import formula_check
from test_core import plan,book

def test_fixed_values_skip_formula_check_without_claiming_calculation_pass():
    entry=plan().entries[0];entry.source={'artifact_id':'source','sheet':'现货','cells':{'target_price':'A1'}}
    result=formula_check(entry,{'source':book({'A1':{'type':'n','value':'79.8'}})})
    assert result['status']=='NOT_APPLICABLE' and not result['checked']
    assert '没有Excel公式' in result['reason'] and '优惠独立验算' in result['reason']

def test_unsupported_formula_remains_unknown_instead_of_skipping():
    entry=plan().entries[0];entry.source={'artifact_id':'source','sheet':'现货','cells':{'target_price':'A1'}}
    result=formula_check(entry,{'source':book({'A1':{'type':'n','value':'79.8','formula':'=VLOOKUP(A2,[3]Sheet!A:I,9,0)'}})})
    assert result['status']=='UNKNOWN' and result['issues']
