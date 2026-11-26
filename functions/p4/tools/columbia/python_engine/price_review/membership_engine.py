"""Activity membership reconciliation with confirmed whole-product coverage."""
from __future__ import annotations
import collections
import posixpath
import re
import zipfile
from dataclasses import asdict, dataclass
from xml.etree import ElementTree as ET

import openpyxl
from openpyxl.utils import get_column_letter

from . import VERSION
from .engine import Cell, Issue, Table, raw, read_table
from .storage import digest
from sap_identity import sap_text

RULE='mall-multi-item-discount-master-mapped-style-v5'
COVERAGE='活动商品编码+商品ID确定商品大表记录；规格编码取第一个横杠前完整编码，再取前7位款号，与品牌Material SKU前7位核对；同款全部颜色、尺码和多个链接合并计数'
NS='http://schemas.openxmlformats.org/spreadsheetml/2006/main'


@dataclass
class Item:
    uid: str
    source: str
    row: int
    code: str
    description: str
    product_ids: str
    counterpart_rows: str
    status: str
    reason: str


@dataclass
class MembershipIssue(Issue):
    target_id: str = ''


@dataclass
class Result:
    summary: dict
    records: list[Item]
    backend_records: list[Item]
    issues: list[MembershipIssue]
    def to_dict(self):return asdict(self)


def layout(path,sheet,columns):
    """Read saved hidden-row flags and real data extent, avoiding phantom 1M rows."""
    with zipfile.ZipFile(path) as z:
        book=ET.fromstring(z.read('xl/workbook.xml'))
        sheets=book.find('{'+NS+'}sheets')
        target=next((s for s in sheets if s.attrib['name']==sheet),None)
        if target is None:raise ValueError(f'缺少品牌工作表「{sheet}」')
        rid=target.attrib['{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id']
        rels=ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
        relative=next(r.attrib['Target'] for r in rels if r.attrib['Id']==rid)
        name=posixpath.normpath(relative.lstrip('/') if relative.startswith('/') else 'xl/'+relative)
        hidden=set();end=3
        with z.open(name) as f:
            for _,element in ET.iterparse(f,events=('end',)):
                if element.tag!='{'+NS+'}row':continue
                number=int(element.attrib['r'])
                if element.attrib.get('hidden') in ('1','true'):hidden.add(number)
                if number>3:
                    for c in element:
                        col=re.sub(r'[0-9]','',c.attrib.get('r',''))
                        if col in columns and any(e.tag in ('{'+NS+'}v','{'+NS+'}is','{'+NS+'}f') for e in c):
                            end=max(end,number);break
                element.clear()
        return hidden,end


def read_visible_brand(path,sheet):
    table=Table(str(path),sheet)
    workbook=None
    try:
        workbook=openpyxl.load_workbook(path,read_only=True,data_only=False,keep_links=False)
        if sheet not in workbook.sheetnames:raise ValueError(f'缺少工作表「{sheet}」')
        s=workbook[sheet];s.reset_dimensions()
        header=next(s.iter_rows(min_row=3,max_row=3),())
        names=[str(c.value).strip() if c.value is not None else '' for c in header]
        for name in ('Material SKU','SKU','Description'):
            if names.count(name)!=1:raise ValueError(f'第3行字段「{name}」缺失或重复')
        positions={name:names.index(name) for name in ('Material SKU','SKU','Description')}
        table.columns={name:get_column_letter(i+1) for name,i in positions.items()}
        hidden,end=layout(path,sheet,set(table.columns.values()))
        from .engine import Row
        hidden_count=0
        for number,row in enumerate(s.iter_rows(min_row=4,max_row=end,max_col=max(positions.values())+1),4):
            cells={name:Cell(row[i].value,row[i].data_type) for name,i in positions.items()}
            if not any(c.value not in (None,'') for c in cells.values()):continue
            if number in hidden:hidden_count+=1;continue
            table.rows.append(Row(number,cells))
        if not table.rows:raise ValueError('所选工作表没有已保存为可见状态的商品记录')
        return table,hidden_count
    except Exception as exc:
        table.errors.append(str(exc));return table,0
    finally:
        if workbook:workbook.close()


def inspect_scope(path,sheet):
    before=digest(path);table,hidden=read_visible_brand(path,sheet)
    if table.errors:raise ValueError('；'.join(table.errors))
    codes=[]
    for row in table.rows:
        try:
            key=sap_text(row.cell('Material SKU'))
            if re.fullmatch(r'[A-Za-z0-9]{10}',key):codes.append(key)
        except ValueError:pass
    if digest(path)!=before:raise ValueError('品牌文件在预览时发生变化，请重新预览')
    return {'sheet':sheet,'visible_rows':len(table.rows),'hidden_rows_excluded':hidden,
            'distinct_codes':len(set(codes)),'invalid_codes':len(table.rows)-len(codes),
            'style_count':len({k[:7] for k in codes if len(k)==10}),
            'scope':'只读取所选工作表保存的可见商品记录；不自行按Y筛选',
            'sha256':before,'rule_version':RULE,'coverage_rule':COVERAGE}



def compare(platform,brand,master,scope,confirmed=False):
    from .membership_mapped import compare as mapped_compare
    return mapped_compare(platform,brand,master,scope,confirmed)


def review_files(platform_path,brand_path,scope,master_path,confirmed=False):
    from .membership_mapped import review_files as mapped_review
    return mapped_review(platform_path,brand_path,scope,master_path,confirmed)
