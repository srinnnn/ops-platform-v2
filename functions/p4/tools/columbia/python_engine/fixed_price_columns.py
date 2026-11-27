"""Explicit price-column adapter; the original identity/money comparator is unchanged."""
import re
from price_review.engine import Cell, Row, Table, amount, read_table
from price_review.fixed_price_engine import (
    PLATFORM_SHEET, BRAND_SHEET, PLATFORM_PRICE, BRAND_PRICE, REQUIRED,
    BRAND_COLUMNS, compare,
)
from price_review.storage import digest
from header_matching import header_key, canonical_headers


def brand_header(worksheet):
    candidates=[]
    identities=tuple(h for h in BRAND_COLUMNS if h!=BRAND_PRICE)
    for number,cells in enumerate(worksheet.iter_rows(),1):
        names=canonical_headers([c.value for c in cells],identities)
        if all(name in names for name in identities):
            candidates.append((number,cells))
    if len(candidates)!=1:
        raise ValueError('原表未找到唯一的SKU、JDE Style、JDE SKU表头行，请检查所选工作表')
    return candidates[0]


def read_selected(path, column, role, sheet_name=None, require_valid=True):
    import openpyxl
    from openpyxl.utils import column_index_from_string, get_column_letter
    name='后台' if role=='platform' else '原表'
    column=str(column).strip().upper()
    if not re.fullmatch(r'[A-Z]{1,3}',column) or column_index_from_string(column)>16384:
        raise ValueError(name+'价格列请填写有效的Excel字母列号，例如 H、Z、FC；不要填写表头名称、数字或单元格地址（最大XFD）')
    index=column_index_from_string(column)-1
    platform=role=='platform'
    sheet=PLATFORM_SHEET if platform else (BRAND_SHEET if sheet_name is None else sheet_name)
    price=PLATFORM_PRICE if platform else BRAND_PRICE
    identities=tuple(h for h in (REQUIRED if platform else BRAND_COLUMNS) if h!=price)
    before=digest(path)
    book=openpyxl.load_workbook(path,read_only=True,data_only=False,keep_links=False)
    try:
        if sheet not in book.sheetnames:raise ValueError(f'{name}缺少工作表「{sheet}」')
        worksheet=book[sheet];worksheet.reset_dimensions();iterator=worksheet.iter_rows()
        header_row,headers=(1,next(iterator,())) if platform else brand_header(worksheet)
        if not platform:iterator=worksheet.iter_rows(min_row=header_row+1)
        if index>=len(headers):raise ValueError(f'{name}{column}列不存在')
        header=headers[index]
        if header.data_type in ('f','e') or not isinstance(header.value,str) or not header.value.strip():
            raise ValueError(f'{name}{column}列第{header_row}行表头为空或无效，请核实列号')
        mapping={}
        # Preserve original platform strict headers and brand whitespace aliases.
        seen=set()
        aliases={header_key(h):h for h in identities}
        for i,cell in enumerate(headers):
            text=str(cell.value).strip() if cell.value is not None else ''
            canonical=text if platform else aliases.get(header_key(text),'')
            if platform and text:
                if text in seen:raise ValueError('后台表头重复：'+text)
                seen.add(text)
            if canonical in identities:
                if canonical in mapping:raise ValueError('必要表头重复：'+canonical)
                mapping[canonical]=i
        missing=set(identities)-set(mapping)
        if missing:raise ValueError(name+f'第{header_row}行缺少字段：'+'、'.join(sorted(missing)))
        if index in mapping.values():raise ValueError(name+'价格列不能选择商品编码、身份或错误信息字段')
        mapping[price]=index
        table=Table(str(path),sheet,columns={h:get_column_letter(i+1) for h,i in mapping.items()})
        samples=[];invalid=0;valid=0
        for number,cells in enumerate(iterator,header_row+1):
            scope=cells if platform else [cells[i] for i in mapping.values() if i<len(cells)]
            if not any(c.value not in (None,'') for c in scope):continue
            values={h:Cell(cells[i].value,cells[i].data_type) if i<len(cells) else Cell() for h,i in mapping.items()}
            table.rows.append(Row(number,values))
            cell=values[price]
            try:amount(cell);valid+=1
            except ValueError:invalid+=1
            if len(samples)<5:
                samples.append({'row':number,'value':str(cell.value) if cell.value is not None else '（空）'})
        if not table.rows:raise ValueError(name+'没有可复核的数据行')
        if require_valid and not valid:raise ValueError(f'{name}{column}列没有有效金额，请核实价格列；公式不使用缓存值')
    finally:book.close()
    if digest(path)!=before:raise ValueError(name+'文件读取期间发生变化，请重新预览')
    return table,{'sheet':sheet,'column':column,'header':header.value.strip(),'samples':samples,
                  'invalid_prices':invalid,'sha256':before}


def inspect_price_columns(platform_path,brand_path,platform_column,brand_column,brand_sheet=None):
    if digest(platform_path)==digest(brand_path):raise ValueError('不同角色不能选择相同内容的文件')
    _,platform=read_selected(platform_path,platform_column,'platform')
    _,brand=read_selected(brand_path,brand_column,'brand',brand_sheet)
    return {'platform_selection':platform,'brand_selection':brand}


def review_selected(platform_path,brand_path,selection,confirmed,brand_sheet=None):
    if not confirmed or not isinstance(selection,dict):raise ValueError('请先预览并确认两份文件的价格列和全部尺码规则')
    try:
        platform,p=read_selected(platform_path,selection['platform_selection']['column'],'platform')
        brand,b=read_selected(brand_path,selection['brand_selection']['column'],'brand',selection['brand_selection']['sheet'] if brand_sheet is None else brand_sheet)
    except (KeyError,TypeError):raise ValueError('价格列选择不完整，请重新预览') from None
    if {'platform_selection':p,'brand_selection':b}!=selection:
        raise ValueError('文件或价格列已变化，请重新预览确认')
    result=compare(platform,brand,True)
    ptitle=f'后台{p["column"]}列「{p["header"]}」'
    btitle=f'原表{b["column"]}列「{b["header"]}」'
    def explain(value):
        return value.replace('后台一口价',ptitle).replace('平台一口价',ptitle).replace('原表D11申请价',btitle)
    for record in result.records:record.reason=explain(record.reason)
    for issue in result.issues:issue.message=explain(issue.message)
    result.summary.update(platform_price=ptitle,brand_price=btitle,price_selection=selection,brand_sheet=b['sheet'],
                          comparison=ptitle+' == '+btitle+'；整数分精确比较，其他匹配规则不变')
    return result


def review_preset(platform_path,brand_path,brand_sheet,confirmed):
    import openpyxl
    from openpyxl.utils import get_column_letter
    before=digest(brand_path)
    book=openpyxl.load_workbook(brand_path,read_only=True,data_only=False,keep_links=False)
    try:
        if brand_sheet not in book.sheetnames:raise ValueError('原表找不到所选工作表，请重新选择')
        sheet=book[brand_sheet];sheet.reset_dimensions()
        _,cells=brand_header(sheet)
        columns=[get_column_letter(i+1) for i,c in enumerate(cells)
                 if isinstance(c.value,str) and header_key(c.value)==header_key(BRAND_PRICE)]
        if len(columns)!=1:raise ValueError('所选原表工作表未找到唯一的D11申请价表头')
    finally:book.close()
    brand,metadata=read_selected(brand_path,columns[0],'brand',brand_sheet,require_valid=False)
    if metadata['sha256']!=before or header_key(metadata['header'])!=header_key(BRAND_PRICE):
        raise ValueError('原表读取期间发生变化，请重新选择文件')
    result=compare(read_table(platform_path,PLATFORM_SHEET,REQUIRED),brand,confirmed)
    result.summary['brand_sheet']=brand_sheet
    return result
