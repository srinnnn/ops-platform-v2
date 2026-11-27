"""Validate seller global-list receipts and fresh official export bytes locally."""
import base64
import re
import zipfile
from xml.etree.ElementTree import ParseError
from defusedxml.common import DefusedXmlException
from datetime import datetime, timedelta, timezone

from .coupon_receipts import validate_seller_session
from .importer import official_gift_rows
from .store import canonical, digest
from .workbook import read_xlsx

ENDPOINT = 'https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities'


def timestamp(value):
    try:
        dt = datetime.fromisoformat(value)
        if dt.tzinfo is None: raise ValueError()
        return dt
    except (ValueError, TypeError): raise ValueError('赠品时间缺失或没有时区') from None


def validate_batch(body, plan, run):
    current = datetime.now(timezone.utc)
    started = timestamp(run['started_at'])
    def fresh(value):
        dt = timestamp(value)
        if dt < started-timedelta(seconds=2) or dt > current+timedelta(seconds=30) or current-dt > timedelta(minutes=15):
            raise ValueError('赠品证据不是本轮新鲜查询/导出')
        return dt

    if body.get('shop_name') != plan.shop_name: raise ValueError('赠品店铺与冻结计划不一致')
    fresh(body.get('captured_at'))
    validate_seller_session(body.get('seller_session'), plan.entries[0].item_id, body['captured_at'], current)
    fresh(body['seller_session']['received_at'])

    def pages(rows):
        if not isinstance(rows, list) or not 1 <= len(rows) <= 100: raise ValueError('赠品全局分页回执缺失')
        page_keys={'query','page','total','total_pages','has_next','received_at','activities','fields_sha256'}
        if any(not isinstance(r,dict) or set(r)!=page_keys for r in rows): raise ValueError('赠品分页回执结构无效')
        total = rows[0].get('total')
        if type(total) is not int or not 0 <= total <= 1000 or len(rows) != max(1, (total+9)//10): raise ValueError('赠品全局分页数量不一致')
        activities = []
        previous = started-timedelta(seconds=2)
        for p, r in enumerate(rows, 1):
            expected = {'endpoint': ENDPOINT, 'method': 'POST', 'body': {'pageSize': 10, 'itemIdOrName': '', 'curPage': p, 'queryPageValid': True, 'promotionName': 'shopFreeSendGiftPart'}}
            subset = r.get('activities')
            if r.get('query') != expected or r.get('page') != p or r.get('total') != total or r.get('has_next') is not (p < len(rows)) or r.get('total_pages') not in ([0,1] if total == 0 else [len(rows)]):
                raise ValueError('赠品回执不是完整无筛选全局查询')
            if not isinstance(subset,list) or len(subset) != max(0,min(10,total-(p-1)*10)) or r.get('fields_sha256') != digest(canonical(subset).encode()):
                raise ValueError('赠品活动字段与分页哈希不一致')
            at = fresh(r.get('received_at'))
            if at < previous: raise ValueError('赠品分页时间乱序')
            previous = at
            for a in subset:
                if not isinstance(a,dict) or set(a) != {'activity_id','name','start','end','level','promotion','status'} or not isinstance(a['activity_id'],str) or not re.fullmatch(r'\d{6,30}',a['activity_id']) or not isinstance(a['name'],str) or len(a['name'])>100 or type(a['level']) is not int or not isinstance(a['promotion'],str) or not isinstance(a['status'],str) or timestamp(a['end']) <= timestamp(a['start']):
                    raise ValueError('赠品活动结构无效')
            activities.extend(subset)
        if len({a['activity_id'] for a in activities}) != total: raise ValueError('赠品活动ID重复')
        return activities

    activities = pages(body.get('pages'))
    if pages(body.get('after_pages')) != activities: raise ValueError('赠品活动在导出期间变化')
    if timestamp(body['after_pages'][0]['received_at']) < timestamp(body['pages'][-1]['received_at']):
        raise ValueError('赠品复查回执时间早于首次列表')
    selected = [a for a in activities if timestamp(a['start']) <= timestamp(plan.phase_end) and timestamp(a['end']) >= timestamp(plan.phase_start)]
    if len(selected)>20 or any(a['level']!=3 or a['promotion']!='tmallItemFreeGift' or a['status']!='EFFECTIVE' for a in selected):
        raise ValueError('本期赠品含未适配的活动级别/状态或超过20个活动')
    exports = body.get('exports')
    if not isinstance(exports,list) or any(not isinstance(e,dict) or not isinstance(e.get('activity_id'),str) for e in exports) or len(exports)!=len(selected) or {e.get('activity_id') for e in exports}!={a['activity_id'] for a in selected}:
        raise ValueError('未提供本期所有关联活动的独立官方导出')
    validated = []
    for a in selected:
        e = next(e for e in exports if e['activity_id']==a['activity_id'])
        for key in ['created','updated','expires']:
            if type(e.get(key)) is not int: raise ValueError('赠品任务时间无效')
        created = fresh(datetime.fromtimestamp(e['created']/1000,timezone.utc).isoformat())
        downloaded = fresh(e.get('downloaded_at'))
        if not e['created']<=e['updated']<=downloaded.timestamp()*1000<e['expires'] or e.get('state')!='COMPLETED' or type(e.get('total')) is not int or e['total']<1 or e.get('current')!=e['total']:
            raise ValueError('赠品任务未完成、已过期或下载时间不一致')
        if downloaded > timestamp(body['after_pages'][0]['received_at']): raise ValueError('赠品下载晚于最终列表复查')
        if not isinstance(e.get('filename'),str): raise ValueError('赠品文件名无效')
        match = re.fullmatch(r'单品买赠_'+a['activity_id']+r'_(\d{12})\.xlsx',e['filename'])
        if not match: raise ValueError('赠品文件名活动ID或时间戳不一致')
        filename_time=datetime.strptime(match[1],'%Y%m%d%H%M').replace(tzinfo=timezone(timedelta(hours=8)))
        if abs((filename_time-created).total_seconds())>120: raise ValueError('赠品文件名与任务创建时间不一致')
        try:
            encoded=e['content_base64']
            if not isinstance(encoded,str) or len(encoded)>7*1024*1024: raise ValueError()
            content=base64.b64decode(encoded,validate=True)
        except (ValueError,KeyError,TypeError): raise ValueError('赠品文件编码无效或过大') from None
        if len(content)>5*1024*1024 or not content.startswith(b'PK'): raise ValueError('赠品文件不是受支持XLSX')
        try: rows=official_gift_rows(read_xlsx(content))
        except (zipfile.BadZipFile,KeyError,ParseError,DefusedXmlException): raise ValueError('赠品文件不是完整官方XLSX结构') from None
        if len(rows)!=e['total']: raise ValueError('赠品导出行数与任务总数不符')
        validated.append({'activity':a,'content':content,'filename':e['filename'],'rows':rows,'exported_at':created.isoformat(),
                          'task':{k:e[k] for k in ('activity_id','filename','state','current','total','created','updated','expires','downloaded_at')}})
    return validated
