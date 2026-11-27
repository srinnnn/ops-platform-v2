"""Read the saved business standard; formula verification is a separate result."""
import re
from decimal import Decimal
from .workbook import CannotVerify

MONEY_FIELDS={'activity_price','target_price','official_discount','item_discount','coupon_discount','threshold'}
CALC_FIELDS={'activity_price','target_price','official_discount','item_discount','coupon_discount'}
ID_FIELDS={'item_id','sku_id','coupon_id','gift_id'}


def validated_saved(cell,key):
    value=cell.get('value')
    if cell.get('type') in {'e','b'}:raise ValueError('源单元格错误或布尔值')
    if value is None or not str(value).strip():raise ValueError('保存值为空')
    if key in MONEY_FIELDS:
        value=Decimal(str(value))
        if not value.is_finite() or value<0:raise ValueError('金额不是有限非负数')
    if key in ID_FIELDS:
        if cell.get('type')=='n':
            number=Decimal(str(value))
            if not number.is_finite() or number!=number.to_integral_value():raise ValueError('ID不是完整整数')
            value=format(number,'f')
            if len(value)>15:raise ValueError('数值型ID超过Excel可靠精度，请以文本提供')
        if not re.fullmatch(r'\d{5,30}',str(value)):raise ValueError('ID缺失或非完整数字')
    return value


def read_standard(engine,sheet,address,key,cell):
    if not cell or cell.get('value') in (None,'') and not cell.get('formula'):
        return None,{'state':'blank'},None
    if not cell.get('formula'):
        try:return validated_saved(cell,key),{'state':'value'},None
        except (ValueError,ArithmeticError) as error:return None,{'state':'error'},str(error)
    computed,error=None,None
    try:computed=engine.cell(sheet,address)
    except (CannotVerify,ValueError,ArithmeticError,RecursionError) as ex:error=str(ex)
    has_saved=cell.get('value') is not None and str(cell['value']).strip()!=''
    if has_saved:
        try:saved=validated_saved(cell,key)
        except (ValueError,ArithmeticError) as ex:return None,{'state':'error'},str(ex)
        same=False
        if error is None:
            try:same=abs(Decimal(str(computed))-Decimal(str(saved)))<=Decimal('0.000000001')
            except (ValueError,ArithmeticError):same=str(computed)==str(saved)
        state='formula_saved_verified' if same else 'formula_saved_unverified' if error else 'formula_saved_mismatch'
        note='按Excel保存值导入；公式依赖未核验' if error else '按Excel保存值导入；公式复算不一致' if not same else 'Excel保存值与公式复算一致'
        detail={'state':state,'cell':address,'value':str(saved),'basis':'excel_saved_value','formula':cell['formula'],
                'verification':'verified' if same else 'unverified' if error else 'mismatch','note':note}
        if error:detail['unverified_reason']=error
        else:detail['recomputed']=str(computed)
        return saved,detail,error or (None if same else '公式复算与Excel保存值不一致')
    if error is not None:return None,{'state':'error'},error+'；无有效的Excel保存值'
    try:
        value=validated_saved({'value':computed,'type':'n' if isinstance(computed,Decimal) else 'str'},key)
        return value,{'state':'formula_recomputed','cell':address,'basis':'formula_recomputed','formula':cell['formula'],
                      'value':str(value),'note':'Excel未保存结果，按受支持公式复算取得'},None
    except (ValueError,ArithmeticError) as ex:return None,{'state':'error'},str(ex)
