"""Dependency-free native guard; the original P4 parser validates again in child."""
import re
from urllib.parse import parse_qsl, urlsplit

BRANDS = frozenset(('e4df136a99874a164cf5910e8f8921c9', 'ac21743329a6a4f80f7be4438c19c5ef'))
PORTAL = 'https://rscsiyu-sit.baozun.com'


def validate_native_review_link(value):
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
    if len(pairs) != 3 or set(scope) != {'brand_id', 'application_id', 'task_id'} or scope['brand_id'] not in BRANDS or \
            scope['application_id'] != 'p4-anf-hco-review' or not re.fullmatch('[A-Za-z0-9_-]{1,128}', scope['task_id']):
        raise ValueError('INVALID_EMPLOYEE_REVIEW_LINK')
    return scope
