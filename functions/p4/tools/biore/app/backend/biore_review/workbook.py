from __future__ import annotations

import io
import posixpath
import re
import zipfile
from decimal import Decimal, ROUND_HALF_UP, ROUND_UP, ROUND_DOWN

from defusedxml import ElementTree as ET
from openpyxl.formula import Tokenizer
from openpyxl.formula.translate import Translator
from openpyxl.utils.cell import range_boundaries, get_column_letter
from .templates import describe_blocks

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


class CannotVerify(ValueError):
    pass


def read_xlsx(content: bytes) -> dict:
    if len(content) > 100 * 1024**2:
        raise ValueError("输入文件超过100MB")
    z = zipfile.ZipFile(io.BytesIO(content))
    if len(z.infolist()) > 5000 or sum(f.file_size for f in z.infolist()) > 500 * 1024**2:
        raise ValueError("解压内容超过限制")
    if any("vbaproject" in n.lower() for n in z.namelist()):
        raise ValueError("首版仅接受无宏xlsx")
    strings = []
    if "xl/sharedStrings.xml" in z.namelist():
        strings = ["".join(t.text or "" for t in si.findall(".//m:t", NS))
                   for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", NS)]
    rels = {r.attrib["Id"]: r.attrib["Target"] for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
    workbook_xml = ET.fromstring(z.read("xl/workbook.xml"))
    properties = workbook_xml.find("m:workbookPr", NS)
    book = {"sheets": [], "date1904": bool(properties is not None and properties.attrib.get("date1904") in {"1", "true"})}
    total = 0
    for sheet in workbook_xml.findall("m:sheets/m:sheet", NS):
        rid = sheet.attrib["{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"]
        target = rels[rid]
        target = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
        if not target.startswith("xl/worksheets/"):
            raise ValueError("无效工作表路径")
        xml = ET.fromstring(z.read(target))
        cells, shared = {}, {}
        for c in xml.findall("m:sheetData/m:row/m:c", NS):
            address, typ = c.attrib["r"], c.attrib.get("t", "n")
            formula, value = c.find("m:f", NS), c.find("m:v", NS)
            value = value.text if value is not None else None
            if typ == "s" and value is not None:
                value = strings[int(value)]
            elif typ == "inlineStr":
                value = "".join(t.text or "" for t in c.findall(".//m:t", NS))
            if formula is None and value is None:
                continue
            total += 1
            if total > 250000:
                raise ValueError("有值单元格超过25万，请分表导入")
            item = {"value": value, "type": typ}
            if formula is not None:
                expression = "=" + (formula.text or "")
                if formula.attrib.get("t") == "shared":
                    si = formula.attrib["si"]
                    if formula.text:
                        shared[si] = (address, expression)
                    elif si in shared:
                        origin, base = shared[si]
                        expression = Translator(base, origin=origin).translate_formula(address)
                    else:
                        expression = "=#REF!"
                item["formula"] = expression
            cells[address] = item
        book["sheets"].append({"name": sheet.attrib["name"], "hidden": sheet.attrib.get("state", "visible") != "visible",
                               "cells": cells, "merges": [m.attrib["ref"] for m in xml.findall("m:mergeCells/m:mergeCell", NS)]})
    return book


class FormulaEngine:
    """Parse an allowlisted Excel expression AST; never execute Python/JS or macros."""
    def __init__(self, book):
        self.sheets = {s["name"]: s["cells"] for s in book["sheets"]}
        self.visiting = set()
        self.cache = {}
        self.steps = 0

    def cell(self, sheet, address):
        address = address.replace("$", "").upper()
        key = (sheet, address)
        self.steps += 1
        if self.steps > 20000 or len(self.visiting) > 100:
            raise CannotVerify("公式依赖过深")
        if key in self.cache:
            return self.cache[key]
        if key in self.visiting:
            raise CannotVerify("循环引用")
        if sheet not in self.sheets:
            raise CannotVerify("缺少被引用的工作表")
        c = self.sheets[sheet].get(address)
        if not c:
            return Decimal(0)
        if c.get("type") == "e":
            raise CannotVerify("源单元格错误：" + str(c["value"]))
        self.visiting.add(key)
        try:
            if c.get("formula"):
                value = self.expression(c["formula"], sheet)
            elif c["type"] == "n" and c["value"] is not None:
                value = Decimal(c["value"])
            elif c["type"] == "b":
                value = c["value"] == "1"
            else:
                value = c["value"] or ""
            self.cache[key] = value
            return value
        except (ArithmeticError, TypeError, KeyError, IndexError) as error:
            raise CannotVerify(str(error)) from error
        finally:
            self.visiting.remove(key)

    def expression(self, expression, sheet):
        try:
            tokens = [t for t in Tokenizer(expression).items if t.type != "WHITE-SPACE"]
        except Exception as error:
            raise CannotVerify("无法解析公式") from error
        if not tokens or len(tokens) > 2000:
            raise CannotVerify("公式为空或过长")
        index = 0
        precedence = {"=": 1, "<>": 1, ">": 1, "<": 1, ">=": 1, "<=": 1, "&": 2,
                      "+": 3, "-": 3, "*": 4, "/": 4}

        def parse(minimum=0):
            nonlocal index
            if index >= len(tokens):
                raise CannotVerify("公式截断")
            t = tokens[index]
            index += 1
            if t.type == "OPERATOR-PREFIX":
                left = ("unary", t.value, parse(5))
            elif t.type == "OPERAND":
                left = ("operand", t.subtype, t.value)
            elif t.type == "PAREN" and t.subtype == "OPEN":
                left = parse()
                if index >= len(tokens) or tokens[index].subtype != "CLOSE":
                    raise CannotVerify("括号未关闭")
                index += 1
            elif t.type == "FUNC" and t.subtype == "OPEN":
                args = []
                while index < len(tokens) and not (tokens[index].type == "FUNC" and tokens[index].subtype == "CLOSE"):
                    args.append(parse())
                    if index < len(tokens) and tokens[index].type == "SEP":
                        index += 1
                    else:
                        break
                if index >= len(tokens) or tokens[index].type != "FUNC" or tokens[index].subtype != "CLOSE":
                    raise CannotVerify("函数参数不完整")
                index += 1
                left = ("function", t.value[:-1].upper().removeprefix("_XLFN."), args)
            else:
                raise CannotVerify("不支持的公式语法：" + t.value)
            while index < len(tokens):
                t = tokens[index]
                if t.type == "OPERATOR-POSTFIX" and t.value == "%":
                    index += 1
                    left = ("percent", left)
                elif t.type == "OPERATOR-INFIX" and t.value in precedence and precedence[t.value] >= minimum:
                    index += 1
                    left = ("binary", t.value, left, parse(precedence[t.value] + 1))
                else:
                    break
            return left

        tree = parse()
        if index != len(tokens):
            raise CannotVerify("存在不支持的运算")
        return self._eval(tree, sheet)

    def _eval(self, node, sheet):
        kind = node[0]
        if kind == "operand":
            subtype, value = node[1:]
            if subtype == "NUMBER":
                return Decimal(value)
            if subtype == "LOGICAL":
                return value == "TRUE"
            if subtype == "TEXT":
                return value[1:-1].replace('""', '"')
            if subtype != "RANGE" or "[" in value or "#" in value:
                raise CannotVerify("外部引用或错误值：" + value)
            target, ref = sheet, value
            if "!" in value:
                target, ref = value.rsplit("!", 1)
                target = target.strip("'").replace("''", "'")
            if ":" in ref:
                if not re.fullmatch(r"\$?[A-Z]+\$?\d+:\$?[A-Z]+\$?\d+", ref, re.I):
                    raise CannotVerify("仅支持有界单元格区域")
                x1, y1, x2, y2 = range_boundaries(ref.replace("$", ""))
                if (x2-x1+1)*(y2-y1+1) > 10000:
                    raise CannotVerify("公式区域过大")
                return [[self.cell(target, f"{get_column_letter(x)}{y}") for x in range(x1,x2+1)] for y in range(y1,y2+1)]
            if not re.fullmatch(r"\$?[A-Z]+\$?\d+", ref, re.I):
                raise CannotVerify("不支持命名区域或隐式引用")
            return self.cell(target, ref)
        if kind == "unary":
            value = self._eval(node[2], sheet)
            return -value if node[1] == "-" else +value
        if kind == "percent":
            return self._eval(node[1], sheet) / Decimal(100)
        if kind == "binary":
            op, a, b = node[1], self._eval(node[2], sheet), self._eval(node[3], sheet)
            if op == "+": return a+b
            if op == "-": return a-b
            if op == "*": return a*b
            if op == "/": return a/b
            if op == "&": return str(a)+str(b)
            if op == "=": return a == b
            if op == "<>": return a != b
            if op == ">": return a > b
            if op == "<": return a < b
            if op == ">=": return a >= b
            if op == "<=": return a <= b
        if kind == "function":
            name, args = node[1:]
            if name == "IF" and len(args) == 3:
                return self._eval(args[1] if self._eval(args[0], sheet) else args[2], sheet)
            if name == "IFS" and len(args) % 2 == 0:
                for i in range(0,len(args),2):
                    if self._eval(args[i], sheet): return self._eval(args[i+1], sheet)
                raise CannotVerify("IFS无匹配条件")
            if name not in {"ROUND", "ROUNDUP", "ROUNDDOWN", "SUM", "MIN", "MAX", "ABS", "AND", "OR"}:
                raise CannotVerify("尚不支持的函数：" + name)
            values = [self._eval(a, sheet) for a in args]
            if name.startswith("ROUND") and len(values) == 2:
                digits = int(values[1])
                if abs(digits)>10: raise CannotVerify("取整精度超限")
                # Excel's binary arithmetic can cancel tiny saved floating residues.
                # A Decimal re-evaluation at that discontinuity cannot prove Excel wrong.
                scaled=abs(values[0].scaleb(digits))
                distance=abs(scaled-scaled.to_integral_value()) if name!='ROUND' else abs(scaled%1-Decimal('.5'))
                if 0<distance<Decimal('0.000000000001'):
                    raise CannotVerify('公式取整位于Excel浮点精度边界，需在Excel中复核，不能据此覆盖保存值或认定公式错误')
                return values[0].quantize(Decimal(1).scaleb(-digits), rounding={"ROUND":ROUND_HALF_UP,"ROUNDUP":ROUND_UP,"ROUNDDOWN":ROUND_DOWN}[name])
            def flatten(v):
                for a in v:
                    if isinstance(a,list): yield from flatten(a)
                    else: yield a
            flat = list(flatten(values))
            if name == "SUM": return sum(v for v in flat if isinstance(v,Decimal))
            if name == "MIN": return min(flat)
            if name == "MAX": return max(flat)
            if name == "ABS" and len(flat)==1: return abs(flat[0])
            if name == "AND": return all(flat)
            if name == "OR": return any(flat)
        raise CannotVerify("不支持的表达式")


ALIASES = {
    "item_id": ["商品id", "商品编号", "链接id", "主品商品id"],
    "sku_id": ["skuid", "sku编码id", "主品skuid"],
    "activity_price": ["活动价", "活动价格"],
    "official_discount": ["官方立减", "官方立减金额"],
    "item_discount": ["店铺立减", "单品立减", "单品立减金额"],
    "coupon_discount": ["商品优惠券", "商品券", "商品券金额", "券面额", "优惠金额"],
    "target_price": ["实际到手价", "目标到手价", "到手价"],
    "display_price": ["页面到手价"],
    "coupon_id": ["券id", "优惠券id"],
    "threshold": ["使用门槛", "门槛", "满减门槛"],
    "gift": ["赠品", "赠品名称", "赠品信息"],
    "gift_id": ["赠品id", "赠品商品id"],
    "gift_quantity": ["赠品数量", "每单赠送数量"],
    "use_start": ["使用开始时间", "使用起始时间"],
    "use_end": ["使用结束时间"],
    "claim_start": ["领取开始时间"],
    "claim_end": ["领取结束时间"],
    "label": ["商品名称", "sku名称", "产品名称"],
}


def normalized(text):
    return re.sub(r"[\s_\-：:]", "", str(text)).lower()


def preview(book):
    sheets = []
    for s in book["sheets"]:
        candidates = {key: [] for key in ALIASES}
        sample = []
        reverse={alias:key for key,aliases in ALIASES.items() for alias in aliases}
        merged_headers=[]
        for merged in s.get("merges",[]):
            x1,y1,x2,y2=range_boundaries(merged)
            cell=s["cells"].get(f"{get_column_letter(x1)}{y1}",{})
            if not cell.get("formula") and isinstance(cell.get("value"),str):
                merged_headers.append((x1,y1,x2,y2,cell["value"],f"{get_column_letter(x1)}{y1}"))
        for address, c in s["cells"].items():
            row = int(re.search(r"\d+", address)[0])
            if c.get("value") is not None and not c.get("formula"):
                label = normalized(c["value"])
                col_letters=re.sub(r"\d", "", address)
                x=range_boundaries(address)[0]
                parents=[]
                for above in (row-1,row-2):
                    parent=s["cells"].get(f"{col_letters}{above}",{})
                    if isinstance(parent.get("value"),str) and not parent.get("formula"):
                        parents.append((parent["value"],f"{col_letters}{above}"))
                parents.extend((value,parent_cell) for x1,y1,x2,y2,value,parent_cell in merged_headers if x1<=x<=x2 and 1<=row-y2<=2)
                combined=next(((str(parent)+str(c["value"]),parent_cell) for parent,parent_cell in parents if normalized(str(parent)+str(c["value"])) in reverse),None)
                if combined:
                    header,parent_cell=combined;label=normalized(header)
                else:
                    header,parent_cell=c["value"],None
                if label in reverse:
                    key=reverse[label]
                    candidates[key].append({"column":col_letters,"header_row":row,"label":header,"normalized_label":label,"cell":address,"parent_cell":parent_cell})
            if row <= 6:
                sample.append({"cell": address, **c})
        sheets.append({"name": s["name"], "hidden": s["hidden"], "nonempty": len(s["cells"]),
                       "max_content_row": max([int(re.search(r"\d+",a)[0]) for a in s["cells"]], default=0),
                       "candidates": candidates, "sample": sample,
                       "blocks": describe_blocks(s,candidates),
                       "fingerprint": [(k,[(v["label"],v["header_row"]) for v in vals]) for k,vals in candidates.items() if vals]})
    return {"sheets": sheets}
