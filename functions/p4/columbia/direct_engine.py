"""Four-file direct-discount review, with explicit source-2 then source-1 pricing."""
from __future__ import annotations

import collections
import re
from dataclasses import asdict, dataclass, field

from .legacy import (Cell, Issue, Record, Table, amount, cents, money_from_cents,
                     raw, read_table)
from .sap_identity import sap_text
from .membership_identity import specification

RULE = 'direct-price-source2-then-source1-price-only-20261021-v3'
PASS_STATUS = '已核对价格全部一致'
SKIP_NO_PRICE = '跳过（无后台活动价）'
SOURCE1_SHEET = 'D11 Pricelist'
SOURCE2_SHEET = '单件折扣'
SOURCE1_PRICE = 'D11\n普惠价 price'
PLATFORM_COLUMNS = ('商品ID', '商品编码', '商品名称', 'SKUID', '规格值', '活动价', '错误信息')
MASTER_COLUMNS = ('在售商品id', '商品名称', '商品编码', 'SKUID', '规格编码', '规格组合')


@dataclass
class DirectRecord(Record):
    master_row: int | None = None
    master_specification: str = ''
    price_source: str = ''
    source_sheet: str = ''
    source_column: str = ''
    source_rows: list[int] = field(default_factory=list)
    notices: list[str] = field(default_factory=list)


@dataclass
class DirectReview:
    summary: dict
    records: list
    issues: list
    mapping_records: list
    overlap_records: list

    def to_dict(self):
        return asdict(self)


def code(cell, label, pattern=r'[A-Za-z0-9]+'):
    try:
        value = sap_text(cell)
    except ValueError as exc:
        raise ValueError(label + '：' + str(exc)) from None
    if not re.fullmatch(pattern, value, re.ASCII):
        raise ValueError(label + '格式无效')
    return value


def key(cell):
    return code(cell, '完整款色编码', r'[A-Za-z0-9]{10}')


def index_source(table, column):
    index, unknown = collections.defaultdict(list), []
    for row in table.rows:
        try:
            index[key(row.cell(column))].append(row)
        except ValueError:
            unknown.append(row.number)
    return index, unknown


def missing_activity_price(cell):
    return cell.kind not in ('f','e') and (cell.value is None or
            isinstance(cell.value,str) and not cell.value.strip())


def build_baseline(master, first, second):
    """All master specifications get a decision; source-2 presence blocks fallback."""
    a, unknown_a = index_source(first, 'SAP')
    b, unknown_b = index_source(second, 'Material SKU')
    overlap = [{'material':k, 'source1_rows':[r.number for r in a[k]],
                'source2_rows':[r.number for r in b[k]], 'selected':'原表2',
                'reason':'先取表二；已从表一待匹配范围排除'} for k in sorted(set(a)&set(b))]
    mappings, sku_index, unknown_master = [], collections.defaultdict(list), []
    for row in master.rows:
        entry = {'master_row':row.number, 'product_id':raw(row.cell('在售商品id')),
                 'product_code':raw(row.cell('商品编码')), 'sku_id':raw(row.cell('SKUID')),
                 'specification':raw(row.cell('规格编码')), 'spec_combination':raw(row.cell('规格组合')),
                 'material':'', 'source':'',
                 'source_sheet':'', 'source_column':'', 'source_rows':[], 'price_raw':'',
                 'price':None, 'price_cents':None, 'errors':[], 'notices':[]}
        try:
            sid = code(row.cell('SKUID'), '大表SKUID', r'[0-9]+')
            sku_index[sid].append(entry)
        except ValueError as exc:
            unknown_master.append(row.number)
            entry['errors'].append(str(exc))
        for name, label, pattern in [('在售商品id','大表商品ID',r'[0-9]+'),('商品编码','大表商品编码',r'[A-Za-z0-9]+')]:
            if name=='商品编码' and row.cell(name).value in (None,''):
                continue
            try:
                value=code(row.cell(name),label,pattern)
                entry['product_id' if name=='在售商品id' else 'product_code']=value
            except ValueError as exc:
                entry['errors'].append(str(exc))
        try:
            material = specification(row.cell('规格编码'))
            entry['material']=material
            chosen = b.get(material) if material in b else a.get(material)
            is_second = material in b
            if unknown_b:
                entry['errors'].append(f'原表2存在无法辨识的款色编码，不能排除优先匹配冲突：行{unknown_b}')
            if not is_second and unknown_a:
                entry['errors'].append(f'原表1存在无法辨识的款色编码，不能确定回退对应关系：行{unknown_a}')
            if not chosen:
                entry['errors'].append('两份原表均未找到该完整款色编码')
            else:
                entry.update(source='原表2' if is_second else '原表1',
                             source_sheet=SOURCE2_SHEET if is_second else SOURCE1_SHEET,
                             source_column=second.columns.get('单价','') if is_second else 'Z',
                             source_rows=[r.number for r in chosen])
                if len(chosen)!=1:
                    entry['errors'].append('所选价格来源的同一完整款色编码重复，不能取首条')
                else:
                    selected=chosen[0]
                    price=selected.cell('单价' if is_second else SOURCE1_PRICE)
                    entry['price_raw']=raw(price)
                    try:
                        # A100... accessory SAPs do not encode a color suffix.
                        # Only compare a color when both fields explicitly encode it.
                        sku=raw(selected.cell('SKU')).strip()
                        if material.isdigit() and re.fullmatch(r'[A-Za-z0-9]+[0-9]{3}',sku) and sku[-3:]!=material[-3:]:
                            entry['notices'].append(
                                f'原表SKU色号{sku[-3:]}与完整SAP色号{material[-3:]}不同；按完整SAP {material}取价')
                        value=cents(amount(price))
                        entry.update(price_cents=value,price=money_from_cents(value))
                    except ValueError as exc:
                        entry['errors'].append('基准价或来源身份无效：'+str(exc))
        except ValueError as exc:
            entry['errors'].append(str(exc))
        mappings.append(entry)
    return mappings, sku_index, overlap, unknown_master


def compare(platform:Table, first:Table, second:Table, master:Table):
    out=DirectReview({'module':'限时折扣单件直降（四文件）','rule_version':RULE,
        'platform_rows':len(platform.rows), 'master_rows':len(master.rows),
        'source1_rows':len(first.rows),'source2_rows':len(second.rows),
        'processed':0,'not_processed':len(platform.rows),'counts':{},
        'status':'表格不适用 / 未执行','review_scope':'仅后台导出记录，逐SKUID核价'},[],[],[],[])
    for table in (platform,first,second,master):
        for error in table.errors:
            out.issues.append(Issue('错误','表格不适用',table.sheet,None,'',error))
    if out.issues:
        return out
    mappings, index, overlap, unknown_master=build_baseline(master,first,second)
    out.mapping_records=mappings;out.overlap_records=overlap
    sku_counts=collections.Counter(raw(r.cell('SKUID')).strip() for r in platform.rows
                                   if not missing_activity_price(r.cell('活动价')))
    used=collections.Counter()
    for row in platform.rows:
        record=DirectRecord(row.number,raw(row.cell('SKUID')),raw(row.cell('商品名称')),
                            raw(row.cell('商品编码')),raw(row.cell('规格值')),'','',
                            raw(row.cell('活动价')),None,None,'',None,None,'待确认','')
        out.records.append(record)
        price_cell=row.cell('活动价')
        if missing_activity_price(price_cell):
            record.status=SKIP_NO_PRICE
            record.reason='后台活动价为空，按价格核对范围跳过；不计入价格一致、差异或待确认，不生成提醒'
            continue
        problems=[]
        try:
            record.platform_price=money_from_cents(cents(amount(row.cell('活动价'))))
        except ValueError as exc:
            problems.append('后台活动价：'+str(exc))
        try:
            pid=code(row.cell('商品ID'),'后台商品ID',r'[0-9]+')
            product_code=code(row.cell('商品编码'),'后台商品编码') if row.cell('商品编码').value not in (None,'') else ''
            sid=code(row.cell('SKUID'),'后台SKUID',r'[0-9]+')
            if sku_counts[sid]>1:
                raise ValueError('后台同一SKUID重复，不能自动通过')
            if raw(row.cell('错误信息')).strip():
                raise ValueError('后台导出含错误信息：'+raw(row.cell('错误信息')))
            choices=index.get(sid,[])
            if len(choices)!=1:
                raise ValueError(f'商品大表按SKUID找到{len(choices)}条，不能唯一对应')
            m=choices[0]
            record.master_row=m['master_row'];record.master_specification=m['specification']
            record.sap=m['material'];record.price_source=m['source']
            record.source_sheet=m['source_sheet'];record.source_column=m['source_column']
            record.source_rows=list(m['source_rows']);record.brand_row=record.source_rows[0] if len(record.source_rows)==1 else None
            record.brand_price_raw=m['price_raw']
            if pid!=m['product_id'] or (product_code and m['product_code'] and product_code!=m['product_code']):
                raise ValueError('后台商品ID/商品编码与商品大表SKUID对应身份冲突；不跨链接取价')
            if unknown_master:
                # A missing key could conceal another entry for the requested SKU.
                raise ValueError(f'商品大表存在无法辨识SKUID的行，不能排除重复：{unknown_master}')
            problems.extend(m['errors'])
            record.notices.extend(m['notices'])
            spec=raw(row.cell('规格值')).strip()
            parts=[s.strip() for s in re.split('[,，]',spec)]
            compact=lambda value:re.sub(r'\s+','',value)
            # Compare actual displayed attributes from the same master SKU.
            # Joining preserves decimal shoe sizes and annotated trouser sizes.
            if row.cell('规格值').kind in ('f','e') or len(parts)!=2 or not all(parts):
                problems.append('后台规格值未明确提供两个规格属性')
            elif compact(m['spec_combination']) not in {compact('.'.join(parts)),compact('.'.join(reversed(parts)))}:
                problems.append('后台规格值与商品大表规格组合不一致')
            else:
                colors=[p[:3] for p in parts if re.fullmatch(r'[0-9]{3}(?:\s+.*)?',p)]
                record.color=colors[0] if len(colors)==1 else ''
                if record.sap.isdigit() and colors and record.sap[-3:] not in colors:
                    record.notices.append(
                        f'后台规格色号{record.color}与大表完整SAP色号{record.sap[-3:]}不同；'
                        f'按同一SKUID对应的完整SAP {record.sap}核价，色号差异不影响价格判定')
            if not m['errors']:
                record.brand_price=m['price']
                used[m['source']]+=1
        except ValueError as exc:
            problems.append(str(exc))
        if problems:
            record.reason='；'.join(dict.fromkeys(problems))
            out.issues.append(Issue('错误','待确认','后台 Sheet0',row.number,record.sap,record.reason,row.number))
        elif record.brand_price is None or record.platform_price is None:
            record.reason='尚未取得双方有效价格，不能自动通过'
            out.issues.append(Issue('错误','待确认','后台 Sheet0',row.number,record.sap,record.reason,row.number))
        else:
            difference=cents(amount(row.cell('活动价')))-m['price_cents']
            record.difference=money_from_cents(difference)
            record.status='一致' if difference==0 else '价格不一致'
            record.reason=(f"后台SKUID → 大表第{record.master_row}行规格 {record.master_specification} → "
                           f"{record.price_source}「{record.source_sheet}」第{record.brand_row}行 {record.source_column}列")
            if difference:
                out.issues.append(Issue('警示','价格不一致','后台 Sheet0',row.number,record.sap,record.reason,row.number))
    counts=dict(collections.Counter(r.status for r in out.records))
    out.summary.update(processed=len(out.records),not_processed=0,counts=counts,
        compared_rows=counts.get('一致',0)+counts.get('价格不一致',0),
        skipped_no_price=counts.get(SKIP_NO_PRICE,0),
        color_notice_rows=sum(bool(r.notices) for r in out.records),
        price_source_counts=dict(used),overlap_keys=len(overlap),
        source2_master_rows=sum(m['source']=='原表2' for m in mappings),
        source1_master_rows=sum(m['source']=='原表1' for m in mappings),
        unmatched_master_rows=sum(not m['source'] for m in mappings),
        status='发现价格差异' if counts.get('价格不一致') else '部分有价记录未完成比价' if counts.get('待确认')
               else PASS_STATUS if counts.get('一致') else '无活动价记录，未执行价格比较' if out.records else '无后台记录，未执行')
    assert len(out.records)==len(platform.rows)
    return out


def review_files(platform_path, first_path, second_path, master_path):
    platform=read_table(platform_path,'Sheet0',PLATFORM_COLUMNS,required_only=True)
    first=read_table(first_path,SOURCE1_SHEET,('SAP','SKU',SOURCE1_PRICE),header_row=3,required_only=True)
    if not first.errors and first.columns.get(SOURCE1_PRICE)!='Z':
        first.errors.append('原表1的Z列必须是 D11普惠价 price；不能改用其他价格列')
    second=read_table(second_path,SOURCE2_SHEET,('Material SKU','SKU','单价'),header_row=3,required_only=True)
    master=read_table(master_path,'Sheet0',MASTER_COLUMNS,required_only=True)
    return compare(platform,first,second,master)
