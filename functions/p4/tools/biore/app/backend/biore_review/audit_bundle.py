"""A per-run business index over immutable source and receipt objects."""
import csv
import io

from .store import canonical
from .workspace import LABELS, EVENT_LABELS


def acknowledged(finding):
    return any(a.get('action') == 'ACKNOWLEDGED' for a in finding.get('actions', []))


def bundle_files(store, run, plan, findings, artifacts):
    mappings = [store.get('mapping', i) for i in
                [plan.get('mapping_id'), *plan.get('auxiliary_mapping_ids', [])] if i]
    metadata = [store.get('artifact', a) for a in sorted(artifacts)]
    events = store.events(run['id'])
    # Preparation precedes a run. Include only events belonging to its sources/plan.
    mapping_ids = {m['id'] for m in mappings}
    preparation = []
    for event in store.events():
        data = event['data']; entity = data.get('entity', {})
        if (event['action'] == 'INPUT_IMPORTED' and data.get('artifact_id') in plan['artifact_ids']
                or entity.get('kind') == 'mapping' and entity.get('id') in mapping_ids
                or entity.get('kind') == 'plan' and entity.get('id') == plan['id']):
            preparation.append(event)
    context = {'run_id': run['id'], 'plan': plan, 'mappings': mappings,
               'artifacts': metadata, 'findings': findings,
               'preparation_events': preparation,
               'notice': '悉知仅记录业务点击确认，不表示问题已处理或核验通过。'}
    headers = ['记录类型', '核验批次', '记录编号', '商品ID', 'SKU', '核验模块', '核验结论',
               '原因或操作', '悉知状态', '时间', 'Windows账号', '设备', '关联文件或证据', '完整内容JSON']
    rows = []
    def add(kind, identifier='', item='', sku='', module='', status='', reason='', ack='',
            at='', actor=None, evidence='', detail=None):
        actor = actor or {}
        rows.append([kind, run['id'], identifier, item, sku, LABELS.get(module, module), status,
                     reason, ack, at, actor.get('windows_user', ''), actor.get('device', ''),
                     evidence, canonical(detail) if detail is not None else ''])
    for a in metadata:
        add('原表上传' if a['id'] in plan['artifact_ids'] else '采集证据文件', a['id'],
            reason=a['name'], evidence='objects/' + a['id'], detail=a)
    for m in mappings:
        add('选列与范围确认', m['id'], at=m.get('created_at', ''), detail=m,
            evidence='objects/' + m['mapping']['artifact_id'])
    add('清单与规则确认', plan['id'], at=plan.get('created_at', ''), detail=plan)
    for e in plan['entries']:
        add('商品标准与来源', e['id'], e.get('item_id'), e.get('sku_id'), detail=e)
    for o in run.get('observations', []):
        entry = next((e for e in plan['entries'] if e['id'] == o['entry_id']), {})
        add('后台采集', o['event_id'], entry.get('item_id'), entry.get('sku_id'), o['module'],
            reason=o.get('error') or '收到采集回执', at=o.get('captured_at'),
            evidence='objects/' + o['evidence_id'], detail=o)
    by_id = {f['id']: f for f in findings}
    report = run.get('report') or {}
    for r in report.get('results', []) + report.get('gift_rule_results', []):
        f = by_id.get(r.get('finding_id'), {})
        add('核验结果', r.get('finding_id') or r['entry_id'], r.get('item_id'), r.get('sku_id'),
            r['module'], r['status'], r['reason'],
            ('已悉知' if acknowledged(f) else '待悉知') if f else '', detail=r)
    for f in findings:
        r = f['result']
        for a in f.get('actions', []):
            add('悉知确认' if a['action'] == 'ACKNOWLEDGED' else '历史处理记录', f['id'],
                r.get('item_id'), r.get('sku_id'), r['module'], r['status'], a.get('note', ''),
                '已悉知' if a['action'] == 'ACKNOWLEDGED' else '', a['at'], a.get('actor'), detail=a)
    for e in preparation + events:
        add('操作记录', str(e['seq']), reason=EVENT_LABELS.get(e['action'], e['action']),
            at=e['received_at'], actor=e.get('actor'), detail=e)
    stream = io.StringIO(newline='')
    writer = csv.writer(stream)
    writer.writerow(headers)
    # Treat merchant/user-controlled values as text when opened by Excel.
    for row in rows:
        writer.writerow(["'" + str(v) if str(v).lstrip().startswith(('=', '+', '-', '@')) else
                         '' if v is None else v for v in row])
    return {'audit-summary.csv': stream.getvalue().encode('utf-8-sig'),
            'audit-context.json': canonical(context).encode(),
            'mappings.json': canonical(mappings).encode(),
            'artifacts.json': canonical(metadata).encode()}
