"""Versioned, task-bound execution input; original workbooks remain in Core."""
from collections import Counter
from copy import deepcopy
from hashlib import sha256
import json
import re

from .domain import ReviewError, normalize_product_code
from .workbooks import ColumnFilter, SheetFilter, SheetProducts, filter_value_label

RULE_VERSION = 'af-hco-review-rules-v1'
SHEET_FIELDS = ('sheet_name', 'data_rows', 'codes', 'new_codes', 'price_flags', 'applied_filters')
BINDING_FIELDS = ('task_id', 'employee_id', 'brand_id', 'application_id', 'shop_id',
                  'brand', 'standard_sha256', 'parameters')


def _canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode('utf-8')


def prepared_binding(task):
    try:
        binding = {k: deepcopy(task[k]) for k in BINDING_FIELDS}
        if any(not isinstance(binding[k], str) or not binding[k] for k in BINDING_FIELDS if k != 'parameters'):
            raise ValueError
        if (binding['application_id'] != 'p4-anf-hco-review'
                or binding['shop_id'] != {'ANF': 'ANF0S01', 'HCO': 'HCO0S01'}.get(binding['brand'])
                or not re.fullmatch('[a-f0-9]{64}', binding['standard_sha256'])):
            raise ValueError
        parameters = binding['parameters']
        if (not isinstance(parameters, dict)
                or not parameters.keys() <= {'activity_id', 'sheets', 'baseline_sheet', 'filters', 'product_source', 'workbook_id'}
                or not isinstance(parameters.get('activity_id'), str)
                or not re.fullmatch('P[0-9]+', parameters['activity_id'])
                or parameters.get('workbook_id') is not None
                or parameters.get('product_source', 'DATA_QUERY') not in ('DATA_QUERY', 'PAGE')):
            raise ValueError
        sheets = parameters.get('sheets')
        baseline = parameters.get('baseline_sheet')
        if (not isinstance(sheets, list) or not sheets or any(not isinstance(s, str) or not s for s in sheets)
                or len(set(sheets)) != len(sheets)
                or baseline is not None and (not isinstance(baseline, str) or not baseline or baseline in sheets)):
            raise ValueError
        filters = parameters.get('filters', [])
        if not isinstance(filters, list):
            raise ValueError
        names = []
        for config in filters:
            if not isinstance(config, dict) or not config.keys() <= {'sheet_name', 'price_flags', 'columns'}:
                raise ValueError
            columns = config.get('columns', [])
            if not isinstance(columns, list):
                raise ValueError
            rules = []
            for c in columns:
                if not isinstance(c, dict) or set(c) != {'column_index', 'values'} or not isinstance(c['values'], list):
                    raise ValueError
                rules.append(ColumnFilter(c['column_index'], tuple(c['values'])))
            flags = config.get('price_flags', ['RL'])
            if not isinstance(flags, list):
                raise ValueError
            parsed = SheetFilter(config['sheet_name'], tuple(flags), tuple(rules))
            if parsed.sheet_name not in sheets + ([baseline] if baseline else []):
                raise ValueError
            names.append(parsed.sheet_name)
        if len(set(names)) != len(names):
            raise ValueError
        _canonical(binding)
        return binding
    except (KeyError, TypeError, ValueError, OverflowError):
        raise ReviewError('执行数据任务绑定无效') from None


def build_prepared_input(task, parsed):
    # Row periods and brand counts belong to the server preview, not the v1 execution contract.
    payload = {'schema_version': 1, 'rule_version': RULE_VERSION,
               'binding': prepared_binding(task),
               'sheets': [{key: getattr(row, key) for key in SHEET_FIELDS} for row in parsed]}
    # Convert tuples to their JSON wire representation before validating.
    payload = json.loads(_canonical(payload))
    payload['sha256'] = sha256(_canonical(payload)).hexdigest()
    validate_prepared_input(payload, task)
    return payload


def validate_prepared_input(data, task):
    try:
        if (not isinstance(data, dict) or set(data) != {'schema_version', 'rule_version', 'binding', 'sheets', 'sha256'}
                or type(data['schema_version']) is not int or data['schema_version'] != 1
                or data['rule_version'] != RULE_VERSION or _canonical(data['binding']) != _canonical(prepared_binding(task))):
            raise ValueError
        digest = sha256(_canonical({k: v for k, v in data.items() if k != 'sha256'})).hexdigest()
        if data['sha256'] != digest or ('prepared_input_sha256' in task and task['prepared_input_sha256'] != digest):
            raise ValueError
        params = data['binding']['parameters']
        names = params['sheets'] + ([params['baseline_sheet']] if params.get('baseline_sheet') else [])
        if not isinstance(data['sheets'], list) or len(data['sheets']) != len(names):
            raise ValueError
        configs = {f['sheet_name']: f for f in params.get('filters', [])}
        output = []
        for name, row in zip(names, data['sheets']):
            if (not isinstance(row, dict) or set(row) != set(SHEET_FIELDS)
                    or row['sheet_name'] != name or type(row['data_rows']) is not int or row['data_rows'] < 1):
                raise ValueError
            codes, new = row['codes'], row['new_codes']
            if not isinstance(codes, list) or not codes or len(codes) > row['data_rows']:
                raise ValueError
            if any(not isinstance(c, str) or normalize_product_code(c) != c for c in codes):
                raise ValueError
            stage = bool(params.get('baseline_sheet') and name in params['sheets'])
            if stage:
                if (not isinstance(new, list) or any(not isinstance(c, str) for c in new)
                        or Counter(new) - Counter(codes)):
                    raise ValueError
            elif new is not None:
                raise ValueError
            config = configs.get(name, {})
            allowed_flags = (config.get('price_flags', ['RL']),) if config else (['RL'], [])
            if row['price_flags'] not in allowed_flags or not isinstance(row['applied_filters'], list):
                raise ValueError
            rules = config.get('columns', [])
            if len(row['applied_filters']) != len(rules):
                raise ValueError
            for description, rule in zip(row['applied_filters'], rules):
                if (not isinstance(description, dict) or set(description) != {'column_index', 'header', 'values'}
                        or type(description['column_index']) is not int or description['column_index'] != rule['column_index']
                        or not isinstance(description['header'], str) or not description['header'].strip()
                        or description['values'] != [{'key': k, 'label': filter_value_label(k)} for k in rule['values']]):
                    raise ValueError
            output.append(SheetProducts(name, row['data_rows'], tuple(codes), tuple(new) if stage else None,
                                        tuple(row['price_flags']), tuple(deepcopy(row['applied_filters']))))
        return output
    except (KeyError, TypeError, ValueError, OverflowError):
        raise ReviewError('执行数据摘要、范围或内容不匹配') from None
