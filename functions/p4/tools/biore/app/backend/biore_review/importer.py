import re
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP

from openpyxl.utils.datetime import CALENDAR_MAC_1904, CALENDAR_WINDOWS_1900, from_excel

from .models import MappingInput
from .workbook import FormulaEngine, CannotVerify, preview
from .templates import mapping_template
from .gift_names import parse_name_rules
from .standard_values import read_standard, MONEY_FIELDS, CALC_FIELDS
from openpyxl.utils.cell import range_boundaries, column_index_from_string


TIME_FIELDS={"use_start","use_end","claim_start","claim_end"}


def local_time(value, date1904=False):
    if isinstance(value,Decimal):
        if not Decimal(30000)<=value<=Decimal(80000):
            raise ValueError("Excel日期序号不在可接受范围")
        parsed=from_excel(float(value),epoch=CALENDAR_MAC_1904 if date1904 else CALENDAR_WINDOWS_1900)
    else:
        parsed=datetime.fromisoformat(str(value).strip().replace("/","-"))
    if not isinstance(parsed,datetime):
        raise ValueError("时间字段缺少日期")
    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone(timedelta(hours=8)))).isoformat()


def parse_gifts(text):
    gifts=[]
    for part in str(text).split("|"):
        fields=part.split(",",3)
        if len(fields)<3 or not fields[0].isdigit() or not fields[1].isdigit() or not fields[2].isdigit() or int(fields[2])<=0:
            raise ValueError("赠品必须映射到ID/数量，或使用官方导出格式")
        gifts.append({"gift_id":fields[0],"gift_sku_id":fields[1],"quantity":int(fields[2]),"title":fields[3] if len(fields)>3 else ""})
    return gifts


def mapped_entries(book, mapping: MappingInput):
    sheets={s["name"]:s for s in book["sheets"]}
    if mapping.sheet not in sheets: raise ValueError("工作表不存在")
    cells=sheets[mapping.sheet]["cells"]
    blocks=preview({"sheets":[sheets[mapping.sheet]]})["sheets"][0]["blocks"]
    selected=next((b for b in blocks if b["id"]==mapping.block_id),None) if mapping.block_id else None
    if mapping.block_id and not selected: raise ValueError("识别区块已变化，请重新选择区块并确认映射")
    if selected:
        if not selected["start_row"]<=mapping.start_row<=mapping.end_row<=selected["end_row"]:
            raise ValueError("数据行超出所选业务区块，请重新确认范围")
        if any(not selected["left_column"]<=column_index_from_string(col)<=selected["right_column"] for col in mapping.columns.values() if col):
            raise ValueError("映射列跨越所选业务区块，不能混用并排表的字段")
    def merged_item_address(row, address):
        if mapping.columns.get("item_id") is None:return address
        col=column_index_from_string(mapping.columns["item_id"])
        for merged in sheets[mapping.sheet].get("merges",[]):
            x1,y1,x2,y2=range_boundaries(merged)
            lower,upper=(selected['start_row'],selected['end_row']) if selected else (mapping.start_row,mapping.end_row)
            if x1==x2==col and lower<=y1<row<=y2<=upper:
                top=f"{mapping.columns['item_id']}{y1}"
                if re.fullmatch(r"\d{5,30}",str(cells.get(top,{}).get("value",""))):return top
        return address
    engine=FormulaEngine(book)
    entries,excluded=[],[]
    for row in mapping.row_numbers if mapping.row_numbers is not None else range(mapping.start_row,mapping.end_row+1):
        addresses={key:f"{col}{row}" for key,col in mapping.columns.items() if col}
        if not any(address in cells for address in addresses.values()): continue
        inherited={}
        if "item_id" in addresses and addresses["item_id"] not in cells:
            resolved=merged_item_address(row,addresses["item_id"])
            if resolved!=addresses["item_id"]:
                inherited["item_id"]={"from":resolved,"to":addresses["item_id"],"basis":"explicit_merged_cell_within_selected_block"}
                addresses["item_id"]=resolved
        values,errors,saved_formula_values,issues,states,calculation_errors,recomputed_values={},[],{},{},{},[],{}
        for key,address in addresses.items():
            c=cells.get(address)
            v,state,error=read_standard(engine,mapping.sheet,address,key,c)
            states[key]=state
            values[key]=None
            if v is not None:
                if key in TIME_FIELDS:
                    try:values[key]=local_time(Decimal(str(v)) if c.get('type')=='n' else v,book.get("date1904",False))
                    except (TypeError,ValueError,OverflowError,ArithmeticError):error='时间字段不是有效日期'
                else:
                    values[key]=str(v)
            if state.get('verification') in {'unverified','mismatch'}:saved_formula_values[key]=state
            if state['state']=='formula_recomputed':recomputed_values[key]=state
            if error:
                message=f"{address}: {error}"+('；'+state['note'] if values[key] is not None and state.get('note') else '')
                errors.append(message)
                if key in CALC_FIELDS and values[key] is None:calculation_errors.append(message)
                if values[key] is None:issues[key]=f"{address}读取失败：{error}"
        item_id=values.get("item_id")
        if not item_id or not re.fullmatch(r"\d{5,30}",item_id):
            excluded.append({"row":row,"reason":"商品ID缺失或非完整数字","values":values})
            continue
        source={"artifact_id":mapping.artifact_id,"sheet":mapping.sheet,"row":row,"cells":addresses}
        source['reader_version']='saved_standards_v3'
        source['field_states']=states
        if mapping.absent_fields:source['standard_absences']=mapping.absent_fields
        if saved_formula_values:source["saved_formula_values"]=saved_formula_values
        if recomputed_values:source['recomputed_formula_values']=recomputed_values
        if inherited:source["inherited_cells"]=inherited
        if selected:source["block_id"]=selected["id"]
        sku=values.get("sku_id") or None
        if sku is not None and not re.fullmatch(r"\d{5,30}",sku):
            issues["sku_id"]="SKU ID缺失或非完整数字；仅赠品和页面价保留缺口"
            sku=None
        money={}
        for f in ["activity_price","target_price","official_discount","item_discount","coupon_discount","threshold"]:
            v=values.get(f)
            if v is not None:
                try:
                    d=Decimal(v)
                    if not d.is_finite() or d<0: raise ValueError("不是非负有限数")
                    money[f]=str(d.quantize(Decimal("0.01"),rounding=ROUND_HALF_UP))
                except (ArithmeticError,ValueError):
                    errors.append(f"{f}不是有效金额")
                    issues[f]=f"{addresses.get(f,f)}不是有效金额"
                    if f in CALC_FIELDS:calculation_errors.append(issues[f])
        discounts=[]
        for f,name in [("official_discount","官方立减"),("coupon_discount","商品券"),("item_discount","单品立减")]:
            if f in mapping.absent_fields:
                money[f]='0.00'
                states[f]={'state':'not_applicable_confirmed_zero','basis':'explicitly_confirmed_absent_field'}
            if mapping.blank_discounts_zero and f in addresses and states.get(f,{}).get('state')=='blank':
                money[f]='0.00'
                states[f]={'state':'blank_confirmed_zero','basis':'confirmed_blank_discounts_zero'}
            if f in money:
                discounts.append({"name":name,"kind":"fixed","value":money[f],"base":"activity","digits":2,"rounding":"half_up"})
            elif f not in addresses or f in issues or not mapping.blank_discounts_zero:
                message=f"{name}列未映射，不能按0处理" if f not in addresses else issues.get(f) or f"{name}未提供，尚未确认空白表示不参与"
                errors.append(message)
                calculation_errors.append(message)
        expected_coupons=[]
        if "coupon_discount" in money:
            coupon={"amount":money["coupon_discount"]}
            for key in ["threshold","coupon_id","use_start","use_end","claim_start","claim_end"]:
                if values.get(key) is not None:
                    coupon[key]=money.get(key,values[key])
            expected_coupons=[coupon]
        expected_gifts=None
        expected_gift_names=None
        if values.get("gift_id"):
            try:
                if not values["gift_id"].isdigit() or int(values.get("gift_quantity") or "0")<=0:raise ValueError("赠品ID或数量无效")
                expected_gifts=[{"gift_id":values["gift_id"],"gift_sku_id":"0","quantity":int(values["gift_quantity"])}]
            except (ValueError,TypeError):issues["gift"]="赠品ID或数量无效；赠品核验保留缺口"
        elif values.get("gift"):
            gift=values["gift"]
            if gift in mapping.gift_aliases: expected_gifts=mapping.gift_aliases[gift]
            else:
                try: expected_gifts=parse_gifts(gift)
                except ValueError:
                    try:expected_gift_names=parse_name_rules(gift)
                    except ValueError as error:issues['gift']=str(error)
        elif mapping.blank_gifts_none and 'gift' in addresses and states.get('gift',{}).get('state')=='blank':
            expected_gift_names=[]
            source['blank_gifts_none_confirmed']=True
        elif 'gift' in mapping.absent_fields:
            expected_gift_names=[]
            source['gift_absence_confirmed']=True
        if issues:source["field_issues"]=issues
        source['calculation_errors']=list(dict.fromkeys(calculation_errors))
        entries.append({"id":uuid.uuid4().hex,"item_id":item_id,"sku_id":sku,
                        "quantity":1,"label":values.get("label") or f"{mapping.sheet} 第{row}行",
                        "activity_price":money.get("activity_price"),"target_price":money.get("target_price"),
                        "discounts":discounts,"calculation_confirmed":mapping.calculation_confirmed,
                        "expected_coupons":expected_coupons,"expected_gifts":expected_gifts,"expected_gift_names":expected_gift_names,
                        "source":source,"input_errors":errors})
    if selected is None:
        matches=[b for b in blocks if b["columns"].get("item_id")==mapping.columns.get("item_id")
                 and b["start_row"]<=mapping.start_row<=mapping.end_row<=b["end_row"]]
        if len(matches)==1:selected=matches[0]
    template=mapping_template(selected,mapping.columns) if selected else None
    return {"entries":entries,"excluded":excluded,"mapping":mapping.model_dump(),"template":template}


def official_gift_rows(book):
    output=[]
    for sheet in book["sheets"]:
        cells=sheet["cells"]
        headers={c: str(cells.get(f"{c}1",{}).get("value","")) for c in ["A","B","C"]}
        if headers["A"]!="商品ID" or "SKU" not in headers["B"] or "赠品" not in headers["C"]: continue
        rows=sorted({int(re.search(r"\d+",a)[0]) for a in cells if re.fullmatch(r"A\d+",a) and a!="A1"})
        for r in rows:
            output.append({"item_id":str(cells[f"A{r}"]["value"]),"sku_id":str(cells[f"B{r}"]["value"]),
                           "gifts":parse_gifts(cells[f"C{r}"]["value"]),"source_cell":f"{sheet['name']}!A{r}:C{r}"})
    if not output: raise ValueError("未识别到官方商品/SKU买赠导出结构")
    if len({(r['item_id'],r['sku_id']) for r in output})!=len(output): raise ValueError("官方导出存在重复主品SKU，需人工确认")
    return output
