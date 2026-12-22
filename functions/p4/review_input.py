"""Bounded, public input facts; never copy the task or merchant credentials."""
from copy import deepcopy
import json
import re

from .collection_schema import EXECUTION_CONTRACT

MAX_INPUT_BYTES = 16 * 1024
RULE_VERSION = 'af-hco-review-rules-v1'


def _text(value, maximum):
    return (isinstance(value, str) and bool(value) and len(value.encode('utf-16-le')) // 2 <= maximum
            and not any(ord(char) < 32 or ord(char) == 127 for char in value))


def _strings(value, maximum, width=2048, *, minimum=1):
    return (isinstance(value, list) and minimum <= len(value) <= maximum
            and all(_text(item, width) for item in value) and len(set(value)) == len(value))


def _parameters(value):
    if (not isinstance(value, dict) or not set(value) <= {'activity_id', 'sheets', 'baseline_sheet', 'filters', 'product_source'}
            or not isinstance(value.get('activity_id'), str) or not re.fullmatch(r'P[0-9]{1,79}', value['activity_id'])
            or not _strings(value.get('sheets'), 255, 31)
            or value.get('baseline_sheet') is not None and
            (not _text(value['baseline_sheet'], 31) or value['baseline_sheet'] in value['sheets'])
            or value.get('product_source') not in ('DATA_QUERY', 'PAGE') or not isinstance(value.get('filters'), list)):
        raise ValueError('INVALID_PUBLIC_REVIEW_INPUT')
    sheets = set(value['sheets']) | {value.get('baseline_sheet')}
    used = set()
    for item in value['filters']:
        if (not isinstance(item, dict) or set(item) != {'sheet_name', 'price_flags', 'columns'}
                or not _text(item.get('sheet_name'), 31) or item['sheet_name'] not in sheets or item['sheet_name'] in used
                or not _strings(item.get('price_flags'), 100, minimum=0)
                or not isinstance(item.get('columns'), list) or len(item['columns']) > 30):
            raise ValueError('INVALID_PUBLIC_REVIEW_INPUT')
        used.add(item['sheet_name'])
        columns = set()
        for column in item['columns']:
            if (not isinstance(column, dict) or set(column) != {'column_index', 'values'}
                    or type(column['column_index']) is not int or not 0 <= column['column_index'] <= 9007199254740991
                    or column['column_index'] in columns or not _strings(column['values'], 20000)
                    or not all(value.startswith(('s:', 'n:', 'd:', 'b:', 'null:')) for value in column['values'])):
                raise ValueError('INVALID_PUBLIC_REVIEW_INPUT')
            columns.add(column['column_index'])
    return deepcopy(value)


def review_input(task):
    """Only new review tasks have this contract; old records remain unconnected."""
    if task.get('execution_contract') != EXECUTION_CONTRACT or task.get('preparation_state') == 'DRAFT':
        return {'source_state': 'NOT_CONNECTED'}
    try:
        standard = task.get('standard_sha256')
        if not isinstance(standard, str) or not re.fullmatch('[a-f0-9]{64}', standard):
            raise ValueError('INVALID_PUBLIC_REVIEW_INPUT')
        value = {'source_state': 'AVAILABLE', 'schema_version': 1, 'rule_version': RULE_VERSION,
                 'standard_sha256': standard, 'parameters': _parameters(task.get('parameters'))}
        if len(json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')) > MAX_INPUT_BYTES:
            raise ValueError('PUBLIC_REVIEW_INPUT_TOO_LARGE')
        return value
    except (ValueError, TypeError, UnicodeError, OverflowError):
        return {'source_state': 'UNAVAILABLE'}
