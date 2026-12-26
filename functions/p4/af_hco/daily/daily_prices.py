import re

PRICE_HEADER_SCAN_ROWS = 20
PRICE_REQUIRED_FIELDS = ('brand', 'code', 'price_flag', 'effective_period')
PRICE_FIELD_HEADERS = {
    'brand': 'Brand', 'code': '商品编号', 'gender': '性别',
    'effective_period': '生效时间', 'time_note': '时间备注',
    'department': 'DEPT_NAME', 'key_item': 'KEY_ITM',
}


def _price_header_candidates(row: tuple) -> dict[str, list[int]]:
    names = [value.strip() if isinstance(value, str) else '' for value in row]
    candidates = {field: [i for i, name in enumerate(names) if name == label]
                  for field, label in PRICE_FIELD_HEADERS.items()}
    candidates['price_flag'] = [i for i, name in enumerate(names)
                                if re.match(r'^Price Flag(?:-|$)', name)]
    return candidates
