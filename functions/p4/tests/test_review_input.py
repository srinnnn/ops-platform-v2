"""Public plan projection does not truncate plans or expose task internals."""
from copy import deepcopy
import json

import pytest

from p4.review_input import MAX_INPUT_BYTES, review_input


def task():
    return dict(execution_contract='af-hco-review-v1', standard_sha256='a'*64,
                parameters=dict(activity_id='P123', sheets=['current'], baseline_sheet='baseline', product_source='DATA_QUERY',
                                filters=[dict(sheet_name='current', price_flags=['RL'], columns=[dict(column_index=0, values=['s:0001', 's:0002'])])]),
                token='never-public', file_id='not-a-parameter', raw_payload={'cookie': 'never-public'})


def test_exact_parameters_are_preserved_and_detached_from_original():
    source = task(); before = deepcopy(source)
    value = review_input(source)
    assert value == dict(source_state='AVAILABLE', schema_version=1, rule_version='af-hco-review-rules-v1',
                         standard_sha256='a'*64, parameters=source['parameters'])
    assert source == before and 'never-public' not in json.dumps(value)
    value['parameters']['sheets'].append('not-original')
    assert source == before


@pytest.mark.parametrize('change', [
    lambda t: t.update(standard_sha256='bad'),
    lambda t: t['parameters'].update(token='secret'),
    lambda t: t['parameters'].update(activity_id='123'),
    lambda t: t['parameters'].update(sheets=['current', 'current']),
    lambda t: t['parameters'].update(baseline_sheet='current'),
    lambda t: t['parameters']['filters'][0].update(sheet_name='outside'),
    lambda t: t['parameters']['filters'][0]['columns'][0].update(column_index=True),
    lambda t: t['parameters']['filters'][0]['columns'][0].update(values=['0001']),
    lambda t: t['parameters']['filters'][0]['columns'][0].update(values=['duplicate', 'duplicate']),
    lambda t: t['parameters']['filters'][0]['columns'][0].update(cookie='secret'),
])
def test_invalid_plan_or_extra_fields_are_unavailable_without_leaking(change):
    source=task(); change(source)
    assert review_input(source) == {'source_state':'UNAVAILABLE'}


def test_old_contract_is_not_invented_and_large_plan_is_not_truncated():
    source=task(); source.pop('execution_contract')
    assert review_input(source) == {'source_state':'NOT_CONNECTED'}
    source=task()
    source['parameters']['filters'][0]['columns'][0]['values']=['s:'+str(i).zfill(8) for i in range(2000)]
    before=deepcopy(source)
    assert len(json.dumps(source).encode()) > MAX_INPUT_BYTES
    assert review_input(source) == {'source_state':'UNAVAILABLE'} and source==before


def test_optional_baseline_and_empty_filters_preserve_known_empty_values():
    source=task(); source['parameters'].pop('baseline_sheet'); source['parameters']['filters']=[]
    assert review_input(source)['parameters']==source['parameters']


def test_no_price_filter_remains_explicit_in_request_and_public_input():
    from p4.pilot import Sheet
    from p4.tools.anf.anf.app import SheetFilterRequest

    for schema in (Sheet, SheetFilterRequest):
        assert schema(sheet_name='current').price_flags == ['RL']
        assert schema(sheet_name='current', price_flags=[]).price_flags == []
        with pytest.raises(ValueError):
            schema(sheet_name='current', price_flags=None)
    source = task()
    item = source['parameters']['filters'][0]
    item['price_flags'] = []
    assert review_input(source)['parameters'] == source['parameters']
    for invalid in [None, [''], ['RL', 'RL'], 'RL', list(map(str, range(101)))]:
        item['price_flags'] = invalid
        assert review_input(source) == {'source_state': 'UNAVAILABLE'}
    item['price_flags'] = []
    item['columns'][0]['values'] = []
    assert review_input(source) == {'source_state': 'UNAVAILABLE'}


def test_af_workspace_summary_still_uses_bounded_input_instead_of_raw_parameters():
    from p4.pilot_state import projection
    source = task()
    source.update(tool='anf', task_id='synthetic-task', employee_id='employee', brand_id='anf',
                  application_id='p4-anf-hco-review', shop_id='ANF0S01', state='PREPARED', _pilot_archive={})
    assert projection(source)['review_input']['parameters'] == source['parameters']
    source['parameters']['filters'][0]['columns'][0]['values'] = ['s:'+str(i).zfill(8) for i in range(2000)]
    value = projection(source)
    assert value['review_input'] == {'source_state': 'UNAVAILABLE'}
    assert 'parameters' not in value and 'never-public' not in json.dumps(value)
