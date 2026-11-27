"""Reconcile via master product code + ID and full SKU prefix, never guess."""
from __future__ import annotations

import collections
import re
from dataclasses import dataclass, asdict

from . import VERSION
from .engine import Table, raw, read_table
from .membership_engine import Item, MembershipIssue, read_visible_brand, RULE, COVERAGE
from sap_identity import sap_text

@dataclass
class Result:
    summary: dict
    records: list
    backend_records: list
    issues: list
    mapping_records: list

    def to_dict(self):
        return asdict(self)


def material(cell):
    key=sap_text(cell)
    if not re.fullmatch(r'[A-Za-z0-9]{10}',key):
        raise ValueError('品牌Material SKU须为完整10位字母数字款色编码')
    return key


def specification(cell):
    if cell.kind in ('f','e') or not isinstance(cell.value,str):
        raise ValueError('规格编码缺失、含公式/错误或不是文本')
    value=cell.value.strip()
    key,sep,size=value.partition('-')
    if not sep or not size.strip() or not re.fullmatch(r'[A-Za-z0-9]{10}',key):
        raise ValueError('规格编码须为完整10位款色编码-尺码；不能按前7位猜测')
    return key


def compare(platform:Table,brand:Table,master:Table,scope,confirmed=False):
    summary={'module':'满减满折商品清单','rule_version':RULE,'software_version':VERSION,
             'scope':scope,'platform_granularity':COVERAGE,'platform_rows':len(platform.rows),
             'brand_rows':len(brand.rows),'master_rows':len(master.rows),'processed':0,
             'counts':{},'status':'表格不适用 / 未执行','quantity_check':'未执行'}
    out=Result(summary,[],[],[],[])
    for table in (platform,brand,master):
        for error in table.errors:
            out.issues.append(MembershipIssue('错误','表格不适用',table.sheet,None,'',error))
    if not confirmed:out.issues.append(MembershipIssue('错误','范围未确认','规则',None,'','请先预览确认品牌可见清单'))
    if out.issues:return out
    def issue(item,category,reason,key=None):
        item.reason=reason
        out.issues.append(MembershipIssue('错误',category,item.source,item.row,key or item.code,reason,None,item.uid))
    def numbers(rows):return '、'.join(str(r.number) for r in rows)
    index=collections.defaultdict(list)
    for r in master.rows:
        try:code=sap_text(r.cell('商品编码'));pid=sap_text(r.cell('在售商品id'))
        except ValueError:continue
        index[(code,pid)].append(r)
    bindex=collections.defaultdict(list)
    for r in brand.rows:
        try:bindex[material(r.cell('Material SKU'))[:7]].append(r)
        except ValueError:pass
    pid_counts=collections.Counter(raw(r.cell('商品ID')).strip() for r in platform.rows)
    coverage=collections.defaultdict(list);blocked=collections.defaultdict(list)
    mapped_by_row={};backend_items={}
    for r in platform.rows:
        item=Item('p'+str(r.number),platform.sheet,r.number,raw(r.cell('商品编码')),raw(r.cell('商品名称')),
                  raw(r.cell('商品ID')),'','待确认','')
        out.backend_records.append(item);backend_items[r.number]=item
        try:code=sap_text(r.cell('商品编码'))
        except ValueError as exc:issue(item,'后台编码无效',str(exc));continue
        try:pid=sap_text(r.cell('商品ID'))
        except ValueError as exc:issue(item,'后台记录异常','商品ID无效：'+str(exc));continue
        if raw(r.cell('错误信息')).strip():issue(item,'后台记录异常','活动导出记录包含错误信息');continue
        if pid_counts[pid]>1:issue(item,'重复商品ID','同一商品ID在活动导出中重复出现，需核实');continue
        matches=index.get((code,pid),[])
        if not matches:
            issue(item,'大表未找到','商品大表中未找到同时符合商品编码和商品ID的记录；不跨商品链接取首条');continue
        keys=set();problems=[];traces=[]
        skus=collections.Counter(raw(m.cell('SKUID')).strip() for m in matches)
        for m in matches:
            entry={'platform_row':r.number,'product_code':code,'product_id':pid,'master_row':m.number,
                   'sku_id':raw(m.cell('SKUID')),'specification':raw(m.cell('规格编码')),'material':'','error':''}
            try:
                key=specification(m.cell('规格编码'));entry['material']=key;keys.add(key[:7])
                sku=sap_text(m.cell('SKUID'))
                if skus[sku]>1:raise ValueError('商品大表中同一SKUID重复，需核实')
            except ValueError as exc:
                entry['error']=str(exc);problems.append(f"大表第{m.number}行：{exc}")
            traces.append(entry)
        out.mapping_records.extend(traces)
        mapped_by_row[r.number]=keys
        item.counterpart_rows='、'.join(str(br.number) for key in sorted(keys) for br in bindex.get(key,[]))
        if problems:
            for key in keys:blocked[key].append(r)
            issue(item,'大表规格异常','；'.join(problems));continue
        for key in keys:coverage[key].append(r)
        extras=keys-set(bindex)
        item.status='额外商品' if extras else '一致'
        item.reason=f'活动商品编码 {code} + 商品ID {pid} → 大表行 {numbers(matches)} → 商品款号 '+ '、'.join(sorted(keys))
        if extras:
            issue(item,'后台额外商品',item.reason+'；品牌可见清单未包含款号：'+'、'.join(sorted(extras)))
    for r in brand.rows:
        item=Item('b'+str(r.number),brand.sheet,r.number,raw(r.cell('Material SKU')),raw(r.cell('Description')),'','','待确认','')
        out.records.append(item)
        try:key=material(r.cell('Material SKU'))[:7]
        except ValueError as exc:issue(item,'品牌编码无效',str(exc));continue
        prs=coverage.get(key,[])
        item.product_ids='、'.join(raw(pr.cell('商品ID')) for pr in prs)
        item.counterpart_rows=numbers(prs)
        if prs:
            item.status='一致';item.reason=f'经商品大表转换后匹配款号 {key}；已确认该商品全部颜色、尺码参加'
        elif blocked.get(key):
            item.reason='大表中存在该款号，但对应商品有规格异常，不能判通过'
        else:
            item.status='未找到商品';item.reason=f'通过商品大表转换后，未找到商品款号 {key}；另有异常记录时需一并核实'
    missing=set(bindex)-set(coverage)-set(blocked);extra=set(coverage)-set(bindex)
    # One missing alert per style, with every missing material and source row listed.
    groups=collections.defaultdict(list)
    for key in sorted(missing):groups[key[:7]].append(key)
    for style,keys in groups.items():
        first=next(i for i in out.records if i.code[:7] in keys)
        rows=[r.number for key in keys for r in bindex[key]]
        issue(first,'后台未找到',f'未找到商品款号 {style}；同款颜色、尺码已合并；品牌原始行：{rows}。需同时核实映射异常记录。',style)
    common=set(bindex)&set(coverage)
    styles=[]
    for key in sorted(set(bindex)|set(coverage)|set(blocked)):
        brs=bindex.get(key,[]);prs=coverage.get(key,[])
        styles.append({'style':key,'status':'一致' if brs and prs else '待确认' if blocked.get(key) else '未找到商品' if brs else '额外商品',
                       'brand_rows':[r.number for r in brs],'backend_rows':[r.number for r in prs],
                       'product_ids':[raw(r.cell('商品ID')) for r in prs]})
    unresolved=any(i.status=='待确认' for i in out.records+out.backend_records)
    bs={k[:7] for k in bindex};ps={k[:7] for k in coverage}
    summary.update({'processed':len(out.records),'backend_processed':len(out.backend_records),
        'counts':dict(collections.Counter(i.status for i in out.records)),
        'backend_counts':dict(collections.Counter(i.status for i in out.backend_records)),
        'brand_style_count':len(bs),'backend_style_count':len(ps),'matched_style_count':len(bs&ps),
        'missing_style_count':len(bs-ps),'extra_style_count':len(ps-bs),
        'missing_styles':sorted(missing),'extra_styles':sorted(extra),
        'mapping_rows':len(out.mapping_records),
        'mapping_failed_products':sum(i.status=='待确认' for i in out.backend_records),
        'missing_brand_records':sum(i.status=='未找到商品' for i in out.records),
        'style_results':styles,
        'quantity_check':'待确认（存在商品映射或数据异常）' if unresolved else '不一致' if missing or extra else '一致',
        'status':'存在待确认' if unresolved else '发现商品清单差异' if missing or extra else '商品与数量一致'})
    assert len(out.records)==len(brand.rows)
    assert len(out.backend_records)==len(platform.rows)
    assert len(common)+len(missing)+len((set(bindex)&set(blocked))-set(coverage))==len(bindex)
    return out


def review_files(platform_path,brand_path,scope,master_path,confirmed=False):
    platform=read_table(platform_path,'Sheet0',('商品ID','商品编码','商品名称','错误信息'),required_only=True)
    brand,_=read_visible_brand(brand_path,scope['sheet'])
    master=read_table(master_path,'Sheet0',('在售商品id','商品编码','SKUID','规格编码'),required_only=True)
    return compare(platform,brand,master,scope,confirmed)
