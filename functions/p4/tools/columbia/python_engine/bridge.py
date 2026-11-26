"""Browser RPC to the same validated desktop business engines, with no GUI."""
import json
from dataclasses import asdict
from price_review.storage import digest


def review(request):
    operation=request['operation']
    files=request.get('files',{})
    options=request.get('options',{})
    if operation=='exceptions-export':
        from exception_export import export
        return export(request.get('result',{}),request.get('context',{}))
    def path(role):
        value=files.get(role)
        if not value:raise ValueError('缺少文件：'+role)
        return value
    if operation=='materials-export':
        import base64
        from io import BytesIO
        import openpyxl
        from openpyxl.styles import Font, PatternFill, Alignment
        from openpyxl.worksheet.table import Table, TableStyleInfo
        rows=request.get('records')
        if not isinstance(rows,list):raise ValueError('素材索引格式不正确')
        book=openpyxl.Workbook();sheet=book.active;sheet.title='素材索引'
        sheet.append(['货号','所在文件夹','完整路径'])
        for item in rows:
            if not isinstance(item,dict) or any(not isinstance(item.get(key),str) for key in ('sku','batch','path')):
                raise ValueError('素材记录缺少货号、所在文件夹或完整路径')
            sheet.append([item['sku'],item['batch'],item['path']])
        for row in sheet:
            for cell in row:
                cell.data_type='s';cell.number_format='@'
                cell.font=Font(name='Microsoft YaHei',size=11)
                cell.alignment=Alignment(vertical='center',wrap_text=True)
        for cell in sheet[1]:
            cell.fill=PatternFill('solid',fgColor='263F60')
            cell.font=Font(name='Microsoft YaHei',size=11,bold=True,color='FFFFFF')
        sheet.column_dimensions['A'].width=30;sheet.column_dimensions['B'].width=36
        sheet.column_dimensions['C'].width=110
        sheet.freeze_panes='A2';sheet.sheet_view.showGridLines=False
        if rows:
            table=Table(displayName='PdpMaterialIndex',ref=f'A1:C{sheet.max_row}')
            table.tableStyleInfo=TableStyleInfo(name='TableStyleMedium2',showRowStripes=True)
            sheet.add_table(table)
        output=BytesIO();book.save(output);book.close()
        return {'filename':'PDP素材索引.xlsx','data':base64.b64encode(output.getvalue()).decode('ascii')}
    if operation=='sheets':
        import openpyxl
        book=openpyxl.load_workbook(path('brand'),read_only=True,data_only=False,keep_links=False)
        try:return {'sheets':book.sheetnames}
        finally:book.close()
    if operation=='membership-preview':
        from membership_headers import inspect_scope
        return inspect_scope(path('brand'),options['sheet'])
    if operation=='coupon-columns':
        from coupon_styles import inspect_columns
        return inspect_columns(path('brand'),options.get('sheet'))
    if operation=='coupon-preview':
        from coupon_styles import inspect_selection
        return inspect_selection(path('brand'),options.get('sheet'),options.get('column'))
    if operation=='fixed-price-preview':
        from fixed_price_columns import inspect_price_columns
        return inspect_price_columns(path('platform'),path('brand'),options.get('platform_column',''),options.get('brand_column',''),options.get('brand_sheet'))
    if operation=='direct-preview':
        from direct_columns import inspect_direct
        if not options.get('source1_sheet') or not options.get('source1_price_column'):
            raise ValueError('请先选择原表1工作表和价格列')
        if not options.get('source2_sheet'):raise ValueError('请先选择原表2工作表')
        return inspect_direct(path('second'),options.get('second_price_header',''),path('brand'),True,options['source1_sheet'],options['source1_price_column'],options['source2_sheet'])
    if operation=='direct-first-columns':
        from direct_columns import inspect_first_columns
        return inspect_first_columns(path('brand'),options.get('sheet'))
    if operation!='review':raise ValueError('未知操作')
    module=request.get('module')
    if len(files)>1 and len(set(digest(p) for p in files.values()))!=len(files):
        raise ValueError('不同角色不能选择相同内容的文件')
    if module=='direct':
        if 'second_price_header' in options:
            from direct_columns import review_selected
            if not options.get('source1_sheet') or not options.get('source1_price_column'):
                raise ValueError('请先选择原表1工作表和价格列')
            if not options.get('source2_sheet'):raise ValueError('请先选择原表2工作表')
            result=review_selected(path('platform'),path('brand'),path('second'),path('master'),options['second_price_header'],options.get('selection'),bool(options.get('confirmed')),True,options['source1_sheet'],options['source1_price_column'],options['source2_sheet']).to_dict()
        else:
            from price_review.direct_engine import review_files
            result=review_files(path('platform'),path('brand'),path('second'),path('master')).to_dict()
    elif module=='legacy':
        from price_review.engine import review_files
        result=review_files(path('platform'),path('brand'),bool(options.get('confirmed'))).to_dict()
    elif module=='membership':
        from membership_headers import review_selected
        scope=options.get('selection')
        if not options.get('confirmed') or not scope:raise ValueError('请先预览并确认品牌可见商品范围')
        result=review_selected(path('platform'),path('brand'),path('master'),scope,True).to_dict()
    elif module=='fixed-price':
        price_mode=options.get('price_columns_mode','preset')
        if price_mode=='custom':
            from fixed_price_columns import review_selected
            result=review_selected(path('platform'),path('brand'),options.get('selection'),bool(options.get('confirmed')),options.get('brand_sheet')).to_dict()
        elif price_mode=='preset':
            if 'brand_sheet' in options:
                from fixed_price_columns import review_preset
                result=review_preset(path('platform'),path('brand'),options['brand_sheet'],bool(options.get('confirmed'))).to_dict()
            else:
                from price_review.fixed_price_engine import review_files
                result=review_files(path('platform'),path('brand'),bool(options.get('confirmed'))).to_dict()
        else:raise ValueError('未知的价格列选择方式')
    elif module=='coupon':
        from coupon_styles import review_selected
        result=review_selected(path('brand'),options.get('selection'),bool(options.get('confirmed')),request['capture'])
    elif module=='web':
        from task_review.engine import read_schedule,automatic_compare
        year=options.get('year')
        if not isinstance(year,int) or not 2000<=year<=2100:raise ValueError('请填写明确的排期年份')
        rows=read_schedule(path('brand'),year)
        result=automatic_compare(request['capture'],rows,collection_complete=True)
        result['source_rows']=[asdict(row) for row in rows]
    else:raise ValueError('未知复核模块')
    result['browser_module']=module
    if module in ('direct','membership','fixed-price'):
        from exception_export import capture_sources
        try:result['exception_sources']=capture_sources(result,files,options)
        except Exception as error:
            # Export evidence must never turn a completed review into a failure.
            result['exception_sources_error']=str(error)
    return result


def run_browser_request(value):
    """Separate actionable input errors from diagnostic Python tracebacks."""
    try:
        return json.dumps({'result':review(json.loads(value))},ensure_ascii=False)
    except ValueError as error:
        import traceback
        return json.dumps({'error':str(error),'detail':traceback.format_exc()},ensure_ascii=False)
