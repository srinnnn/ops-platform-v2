"""JSON boundary validation shared by P3 previews."""

import re
from datetime import datetime


class PreviewError(ValueError):
    def __init__(self, code, field=None, status=422, *, message=None):
        super().__init__(code)
        self.code = code
        self.field = field
        self.status = status
        self.message = message


def fields(value, field, required, optional=()):
    if not isinstance(value, dict) or set(value) - set(required) - set(optional) or set(required) - set(value):
        raise PreviewError("INVALID_FIELDS", field)
    return value


def sequence(value, field, *, limit, minimum=0):
    if not isinstance(value, list) or not minimum <= len(value) <= limit:
        raise PreviewError("INVALID_LIST", field)
    return value


def text(value, field, *, limit=160):
    if (not isinstance(value, str) or not 1 <= len(value) <= limit or value != value.strip()
            or any(ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF for char in value)):
        raise PreviewError("INVALID_TEXT", field)
    return value


def source_row(value, field):
    if type(value) is not int or not 2 <= value <= 1048576:
        raise PreviewError("INVALID_SOURCE_ROW", field)
    return value


def timestamp(value, field):
    if (not isinstance(value, str) or not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})",
            value,
    )):
        raise PreviewError("INVALID_TIMESTAMP", field)
    try:
        return datetime.fromisoformat(value)
    except ValueError as exc:
        raise PreviewError("INVALID_TIMESTAMP", field) from exc


def promotion_text(value, field, *, limit=160):
    value = text(value, field, limit=limit)
    if (not value.isprintable() or value.casefold() == "delete" or value.startswith(("=", "+", "-", "@"))
            or any(c in value for c in ",，\ufffd")):
        raise PreviewError("INVALID_PROMOTION_VALUE", field)
    return value


def promotion_plu(value, field):
    code = promotion_text(value, field, limit=64)
    if code in ("{.itemCode}", "{.skuCode}", "{.errorInfo}"):
        raise PreviewError("TEMPLATE_PLACEHOLDER", field)
    if any(char.isspace() for char in code):
        raise PreviewError("INVALID_PRODUCT_CODE", field)
    return code
