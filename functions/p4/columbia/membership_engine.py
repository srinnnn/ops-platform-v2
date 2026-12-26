"""Activity membership reconciliation with confirmed whole-product coverage."""
from __future__ import annotations
import posixpath
import re
import zipfile
from dataclasses import dataclass
from xml.etree import ElementTree as ET

from .legacy import Issue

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
