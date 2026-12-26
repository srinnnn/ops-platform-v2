"""Detailed read-only exception export; never changes comparison results."""
import json
from io import BytesIO

TITLES={'web':'网页排期核验','coupon':'优惠券核验','legacy':'原表价格核验','direct':'限时折扣复核','membership':'满减满折商品清单复核','fixed-price':'一口价活动价格核查'}
ROLES={'platform':'后台导出表','brand':'品牌原表1','second':'品牌原表2','master':'商品大表'}
LABELS={'platform_row':'后台原始行','product_id':'商品ID','product_ids':'商品ID','sku_id':'SKUID','product_name':'商品名称','description':'商品描述','code':'商品编码','sap':'款色编码','style':'款号','specification':'规格值','color':'颜色','platform_price_raw':'后台价格原文','platform_price':'后台价格','brand_price_raw':'品牌价格原文','brand_price':'品牌价格','difference':'差额','price_source':'价格来源','source_sheet':'品牌工作表','source_column':'品牌价格列','source_rows':'品牌原始行','brand_row':'品牌原始行','brand_rows':'品牌原始行','backend_rows':'后台原始行','master_row':'大表原始行','master_specification':'大表规格编码','counterpart_rows':'对照行','status':'结果','reason':'具体原因','notices':'补充提示','row':'来源行','source':'来源','key':'编码','message':'问题说明','category':'问题类型','severity':'提示等级','material':'完整款色编码','uid':'记录标识','target_id':'关联记录','result_row':'对应后台行','backend_code_original':'后台原始商品编码','backend_name':'后台商品名称','master_name':'大表商品名称','product_code':'用于匹配的商品编码','identity_error':'身份核验问题','errors':'问题原因','match_method':'匹配方式','spec_combination':'规格组合','recovery_source':'补齐来源'}


def text(value):
    if value is None:return ''
    if isinstance(value,(dict,list)):return json.dumps(value,ensure_ascii=False)
    return str(value)


def abnormal(row):
    status=str(row.get('status',''))
    return bool(status) and status not in ('一致','通过','匹配') and not status.startswith('跳过')


def entries(result):
    """Retain every abnormal result and every engine issue in separate sheets."""
    rows=[]
    for dataset in ('records','backend_records','style_records','rule_records'):
        values=result.get(dataset,[])
        if dataset=='style_records':values=values or result.get('summary',{}).get('style_results',[])
        for row in values:
            if abnormal(row):rows.append({'清单':dataset,**row})
    return rows


def numbers(value):
    if isinstance(value,int):return [value]
    if isinstance(value,list):return [n for n in value if isinstance(n,int)]
    if isinstance(value,str):
        import re
        return [int(n) for n in re.findall(r'\d+',value)]
    return []


def references(result,options):
    refs=set();module=result['browser_module']
    selection=options.get('selection') or {}
    brand_sheet=options.get('brand_sheet') or options.get('sheet') or selection.get('sheet') or result.get('summary',{}).get('brand_sheet') or ''
    def add(role,sheet,value):
        for row in numbers(value):
            if row>0 and sheet:refs.add((role,sheet,row))
    for row in entries(result):
        dataset=row['清单']
        if module=='membership':
            role='platform' if dataset=='backend_records' else 'brand'
            add(role,'Sheet0' if role=='platform' else brand_sheet,row.get('row'))
            add('brand',brand_sheet,row.get('brand_rows'))
            add('platform','Sheet0',row.get('backend_rows'))
            add('brand' if role=='platform' else 'platform',brand_sheet if role=='platform' else 'Sheet0',row.get('counterpart_rows'))
        else:
            add('platform','Sheet0',row.get('platform_row'))
            role='second' if row.get('price_source')=='原表2' else 'brand'
            sheet=row.get('source_sheet') or (options.get('source2_sheet') if role=='second' else options.get('source1_sheet')) or brand_sheet
            add(role,sheet,row.get('source_rows') or row.get('brand_row'))
        add('master','Sheet0',row.get('master_row'))
    # Follow mapping evidence linked to abnormal backend rows or SKUIDs.
    bad=entries(result);backend={r.get('platform_row',r.get('row')) for r in bad if r.get('清单') in (('backend_records',) if module=='membership' else ('records','backend_records'))};backend.discard(None)
    skus={r.get('sku_id') for r in bad if r.get('sku_id')}
    for row in result.get('mapping_records',[]):
        if row.get('platform_row',row.get('backend_row')) in backend or row.get('sku_id') in skus:
            add('master','Sheet0',row.get('master_row'))
            role='second' if row.get('source')=='原表2' else 'brand'
            add(role,row.get('source_sheet',''),row.get('source_rows'))
    for issue in result.get('issues',[]):
        add('platform','Sheet0',issue.get('result_row'))
        if str(issue.get('source','')).startswith('后台'):add('platform','Sheet0',issue.get('row'))
    return refs


def capture_sources(result,files,options):
    import openpyxl
    from .header_matching import header_key
    wanted=references(result,options);output=[]
    keys={header_key(h) for h in ('商品ID','在售商品id','商品编码','商品名称','SKUID','SKU','SAP','Material SKU','Description','JDE Style','JDE SKU','规格值','规格编码','规格组合','活动价','一口价','错误信息','D11申请价',options.get('second_price_header',''))}
    keys.discard('')
    selection=options.get('selection') or {}
    selected={'brand':options.get('source1_price_column') or options.get('brand_column') or selection.get('brand_selection',{}).get('column'),'platform':options.get('platform_column') or selection.get('platform_selection',{}).get('column')}
    for role,path in files.items():
        groups={}
        for source,sheet,number in wanted:
            if source==role:groups.setdefault(sheet,set()).add(number)
        if not groups:continue
        book=openpyxl.load_workbook(path,read_only=True,data_only=False,keep_links=False)
        try:
            for sheet,rows in groups.items():
                if sheet not in book.sheetnames:continue
                ws=book[sheet];ws.reset_dimensions();headers={}
                for number,cells in enumerate(ws.iter_rows(max_row=max(rows)),1):
                    # Headers may occur anywhere above data; keep actual header text.
                    for cell in cells:
                        if header_key(cell.value) in keys and cell.value is not None:
                            headers[cell.column_letter]=str(cell.value)
                    if number not in rows:continue
                    values={c.column_letter:{'header':headers.get(c.column_letter,''),'value':text(c.value),'kind':c.data_type} for c in cells if hasattr(c,'column_letter') and (c.column_letter in headers or c.column_letter==selected.get(role))}
                    output.append({'role':role,'sheet':sheet,'row':number,'values':values})
        finally:book.close()
    return output


def export(result,context):
    import openpyxl
    from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
    from openpyxl.styles import Font,PatternFill,Alignment
    module=result.get('browser_module')
    if module not in TITLES:raise ValueError('该复核功能不支持异常明细导出')
    inputs={i['role']:i.get('filename','') for i in context.get('inputs',[]) if 'role' in i}
    book=openpyxl.Workbook();book.remove(book.active);overflow=[]
    def sheet(name,headers,rows):
        ws=book.create_sheet(name);ws.append(headers)
        for row in rows:
            # Explicit text prevents Excel formula execution and preserves codes/zeroes.
            for index,value in enumerate(row,1):
                cell=ws.cell(ws.max_row+1,index) if index==1 else ws.cell(ws.max_row,index)
                content=ILLEGAL_CHARACTERS_RE.sub('�',text(value))
                if len(content)>32767:
                    location=f'{name}!{cell.coordinate}'
                    overflow.extend([location,part//30000+1,content[part:part+30000]] for part in range(0,len(content),30000))
                    content=content[:32000]+'\n完整内容见「长文本续页」：'+location
                cell.value=content;cell.data_type='s'
                cell.alignment=Alignment(vertical='top',wrap_text=True)
        ws.freeze_panes='A2';ws.auto_filter.ref=ws.dimensions
        for cell in ws[1]:cell.font=Font(bold=True,color='FFFFFF');cell.fill=PatternFill('solid',fgColor='014B7D')
        for col in ws.columns:
            header=col[0].value or '';ws.column_dimensions[col[0].column_letter].width=55 if any(k in header for k in ('原因','说明','原文','提示','信息')) else 23
        return ws
    def save():
        if overflow:
            sheet('长文本续页', ['原单元格', '分段序号', '完整文本分段'], list(overflow))
        buffer = BytesIO()
        book.save(buffer)
        book.close()
        return buffer.getvalue()

    records=entries(result)
    if module in ('coupon', 'web'):
        if module == 'coupon':
            labels = {
                'coupon': '优惠券名称', 'coupon_id': '优惠券ID', 'status': '结果', 'reason': '具体原因',
                'style': '完整款号', 'brand_rows': '原表行', 'item': '规则项', 'expected': '应有规则',
                'actual': '实际规则', 'products': '对应商品',
            }
        else:
            labels = {
                'task_id': '网页任务ID', 'task_name': '网页任务名称', 'status': '结果', 'reasons': '具体原因',
                'source': '排期原表行', 'brand_date': '排期日期', 'web_start': '开始时间', 'web_end': '结束时间',
                'brand_speech': '排期文案', 'web_speech': '网页文案', 'candidates': '候选排期行',
            }
        sheet('异常记录', list(labels.values()), [[r.get(k, '') for k in labels] for r in records])
        sheet('任务说明', ['项目', '内容'], [
            ['复核功能', TITLES[module]], ['任务编号', context.get('task_id')],
            ['品牌原表', inputs.get('brand')], ['核验结论', result['summary']['status']],
            ['异常记录数', len(records)], ['结果汇总', result['summary']],
        ])
        return save()
    sources=result.get('exception_sources',[])
    raw_platform={r['row']:r for r in sources if r['role']=='platform'}
    for row in records:
        row['后台文件']=inputs.get('platform','');row['品牌文件']=inputs.get('second' if row.get('price_source')=='原表2' else 'brand','');row['大表文件']=inputs.get('master','')
        raw=raw_platform.get(row.get('platform_row',row.get('row') if row['清单']=='backend_records' else None),{})
        row['后台工作表']='Sheet0' if raw or row.get('platform_row') else ''
        if module=='fixed-price':
            row.setdefault('source_sheet',result.get('summary',{}).get('brand_sheet',''))
            row.setdefault('source_column',result.get('summary',{}).get('brand_columns',{}).get('D11申请价',''))
        for value in raw.get('values',{}).values():
            target={'商品ID':'product_id','商品编码':'后台原始商品编码','商品名称':'product_name','SKUID':'sku_id','规格值':'specification'}.get(value['header'])
            if target and not row.get(target):row[target]=value['value']
        row['排查建议']=advice(row)
    columns=['清单','status','reason','排查建议','后台文件','后台工作表','platform_row','product_id','sku_id','product_name','后台原始商品编码','sap','style','specification','platform_price_raw','platform_price','brand_price_raw','brand_price','difference','品牌文件','price_source','source_sheet','source_column','source_rows','brand_row','大表文件','master_row']
    columns+=list(dict.fromkeys(k for r in records for k in r if k not in columns))
    sheet('异常记录',[LABELS.get(k,k) for k in columns],[[r.get(k,'') for k in columns] for r in records])
    issues=result.get('issues',[]);cols=['severity','category','source','row','key','message','result_row','target_id']
    sheet('引擎提示',[LABELS.get(k,k) for k in cols],[[r.get(k,'') for k in cols] for r in issues])
    backend={r.get('platform_row',r.get('row')) for r in records if r.get('清单') in (('backend_records',) if module=='membership' else ('records',))};backend.discard(None)
    skus={r.get('sku_id') for r in records if r.get('sku_id')}
    mapping=[r for r in result.get('mapping_records',[]) if r.get('platform_row') in backend or r.get('sku_id') in skus]
    cols=list(dict.fromkeys(k for r in mapping for k in r)) or ['master_row','sku_id','errors']
    sheet('大表转换依据',[LABELS.get(k,k) for k in cols],[[r.get(k,'') for k in cols] for r in mapping])
    sheet('原始行明细',['文件角色','原始文件名','工作表','原始行','单元格','原始表头','原始内容','单元格类型'],[[ROLES.get(r['role'],r['role']),inputs.get(r['role'],''),r['sheet'],r['row'],col+str(r['row']),v['header'],v['value'],v['kind']] for r in sources for col,v in r['values'].items()])
    summary=result.get('summary',{})
    sheet('任务说明',['项目','内容'],[['复核功能',TITLES[module]],['任务编号',context.get('task_id','')],['任务时间',context.get('started_at','')],['任务状态',context.get('state') or summary.get('status','')],['异常结果记录数',len(records)],['引擎提示数',len(issues)],['导出范围','全部异常，不受页面搜索、筛选和分页影响；异常记录与引擎提示可能指向同一问题，请勿直接相加计数。'],['原始信息', '包含本次异常相关原始行，公式仅作为文本展示，不重新计算。' if sources else '该结果没有保存异常原始行；已导出结果中已有信息，未记录字段留空，不猜测。'],['原始行采集问题',result.get('exception_sources_error','')],['排查建议','建议仅辅助定位，异常原因以引擎结果为准。'],['结果汇总',summary],['输入文件',context.get('inputs',[])]])
    return save()


def advice(row):
    reason=text(row.get('reason',''))+text(row.get('status',''))
    if '价格不一致' in reason:return '按后台原始行核实活动价，再按品牌工作表、价格列和原始行核实基准价。'
    if '重复' in reason or '多个' in reason:return '查看重复或冲突记录，核实商品ID、SKUID、完整款色编码；不要直接取第一条。'
    if '未找到' in reason or '未匹配' in reason or '额外' in reason:return '核实所选品牌Sheet及参与范围，再用商品ID、款号和大表转换依据查找。'
    return '按具体原因及原始行明细，检查编码、规格、缺失字段和公式/错误值。'
