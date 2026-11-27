"""Shared literal SAP-code reader used by the remaining review modules."""
import re
from price_review.engine import Cell


def sap_text(cell: Cell):
    if cell.kind in ('f','e') or isinstance(cell.value, bool):
        raise ValueError('SAP编码含公式/错误或无效类型')
    value = cell.value
    if isinstance(value, int) or isinstance(value,float) and value.is_integer():
        if value < 0 or value > 999999999999999:
            raise ValueError('SAP数值编码超出可靠识别范围')
        value = str(int(value))
    if not isinstance(value,str) or not re.fullmatch(r'[A-Za-z0-9]+',value.strip()):
        raise ValueError('SAP须为明确的字母数字编码')
    return value.strip()
