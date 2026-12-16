"""Dependency-free native guard; the original P4 parser validates again in child."""
import os
import re
from urllib.parse import parse_qsl, urlsplit

BRANDS = frozenset(('e4df136a99874a164cf5910e8f8921c9', 'ac21743329a6a4f80f7be4438c19c5ef'))
PORTAL = 'https://rscsiyu-sit.baozun.com'
COLLECTOR_BRANDS = {
    'p4-biore-review': 'f394db42f21dc0b14546113c6bad3224',
    'rituals-price-audit': '6fda585d42e1e842fcdc26a34888c3be',
    'p4-bape-price-verification': 'b3fcfcc319ba669fae2a92780cc62601',
    'p4-rapido-review': '842552234f8c9496f6c55ba2359ae221',
    'p4-columbia-review': '44fb5b8cf9f4700a8ca57bd06605377e',
}
MANAGED_APPS = frozenset(('p4-nespresso-price-review','p4-aape-price-verification','p4-biore-review'))

_brand = os.environ.get("OPS_P4_NESPRESSO_BRAND_ID", "")
_shop = os.environ.get("OPS_P4_NESPRESSO_SHOP_ID", "")
if (re.fullmatch("[a-f0-9]{32}", _brand) and re.fullmatch("[1-9][0-9]{0,29}", _shop)
        and _brand not in BRANDS and _brand not in COLLECTOR_BRANDS.values()):
    COLLECTOR_BRANDS["p4-nespresso-price-review"] = _brand


def validate_native_review_link(value):
    scope = validate_dispatch_link(value)
    if scope['application_id'] != 'p4-anf-hco-review':
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    return scope


def validate_dispatch_link(value):
    if not isinstance(value, str) or not value.startswith(('ops-p4-review://start?', 'ops-anf-employee://review?')) or '#' in value or len(value) > 1024:
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    parts = urlsplit(value)
    if (parts.scheme, parts.netloc, parts.path) not in (('ops-p4-review', 'start', ''), ('ops-anf-employee', 'review', '')):
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    try:
        pairs = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True, errors='strict')
    except (ValueError, UnicodeError):
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK') from None
    scope = dict(pairs)
    if len(pairs) != 3 or set(scope) != {'brand_id', 'application_id', 'task_id'} or not re.fullmatch(
            '[A-Za-z0-9][A-Za-z0-9_-]{0,127}', scope['task_id']):
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    if (scope['application_id'] in MANAGED_APPS or scope['application_id'] == 'rituals-price-audit') and not re.fullmatch('[0-9a-f]{32}', scope['task_id']):
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    if scope['application_id'] == 'p4-anf-hco-review':
        if scope['brand_id'] not in BRANDS:
            raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    elif scope['application_id'] == 'p4-aape-price-verification':
        brand = os.getenv('OPS_P4_AAPE_BRAND_ID', '')
        store = os.getenv('OPS_P4_AAPE_SHOP_ID', '')
        if (parts.scheme != 'ops-p4-review' or scope['brand_id'] != brand
                or not re.fullmatch('[a-f0-9]{32}', brand) or brand in BRANDS or brand in COLLECTOR_BRANDS.values()
                or brand == 'f394db42f21dc0b14546113c6bad3224'
                or not re.fullmatch('[1-9][0-9]{0,29}', store) or store == '22'
                or not re.fullmatch('[a-f0-9]{32}', scope['task_id'])):
            raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    elif parts.scheme != 'ops-p4-review' or COLLECTOR_BRANDS.get(scope['application_id']) != scope['brand_id']:
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    return scope
