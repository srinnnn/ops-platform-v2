import csv
import io
import json
import zipfile

import pytest
from fastapi.testclient import TestClient

from biore_review.api import create_app
from biore_review.models import MappingInput
from biore_review.store import canonical, digest
from test_core import plan
from test_templates import fixture_blob


def finished(service, count=18):
    entries=[{**plan().entries[0].model_dump(), 'id':f'row-{i}', 'sku_id':str(5724392456314+i), 'target_price':'1'} for i in range(count)]
    p=service.plan(plan(entries=entries)); r=service.start(p['id']); service.finish(r['id'])
    return r['id'], [f for f in service.store.list('finding') if f['run_id']==r['id']]


def test_single_batch_idempotence_history_and_unchanged_report(tmp_path):
    app=create_app(tmp_path,background=False,minimum_free=0); s=app.state.service
    rid, findings=finished(s)
    original=canonical(s.store.get('run',rid))
    f=findings[0];f['actions']=[{'action':'HANDLING','note':'旧说明','at':'2026-01-01','actor':{}}]
    s.store.put('finding',f['id'],f,'TEST_HISTORY',rid)
    s.action(f['id'],'ACKNOWLEDGED')
    assert s.store.get('finding',f['id'])['actions'][0]['note']=='旧说明'
    before=len(s.store.events(rid));s.action(f['id'],'ACKNOWLEDGED')
    assert len(s.store.events(rid))==before
    ids=[f['id'] for f in findings]
    with pytest.raises(ValueError,match='二次确认'):s.acknowledge(rid,ids)
    assert len(s.acknowledge(rid,ids,True)['acknowledged_ids'])==17
    assert canonical(s.store.get('run',rid))==original
    for f in s.store.list('finding'):
        ack=f['actions'][-1];assert ack['action']=='ACKNOWLEDGED' and ack['actor']==s.store.actor
    assert s.store.verify()
    rows=list(csv.DictReader((tmp_path/'audits'/rid/'audit-summary.csv').open(encoding='utf-8-sig',newline='')))
    assert sum(r['记录类型']=='悉知确认' for r in rows)==18
    assert all(r['悉知状态']=='已悉知' for r in rows if r['记录类型']=='核验结果')


def test_api_atomic_cross_run_auth_and_no_processing_log(tmp_path):
    app=create_app(tmp_path,'secret',background=False,minimum_free=0);s=app.state.service
    with TestClient(app) as c:
        rid,fs=finished(s,2);other,foreign=finished(s,1)
        path=f'/api/v1/runs/{rid}/acknowledgements';h={'Authorization':'Bearer secret'}
        assert c.post(path,json={'finding_ids':[fs[0]['id']]}).status_code==401
        response=c.post(path,headers=h,json={'finding_ids':[fs[0]['id'],foreign[0]['id']], 'confirm_all':True})
        assert response.status_code==400
        assert not s.store.get('finding',fs[0]['id'])['actions']
        assert c.post(path,headers=h,json={'finding_ids':[fs[0]['id']]}).status_code==200
        assert c.post(f"/api/v1/findings/{fs[1]['id']}/actions",headers=h,json={'action':'HANDLING','note':'text'}).status_code==400


def test_integrated_export_includes_original_mapping_and_scoped_preparation(tmp_path):
    app=create_app(tmp_path,background=False,minimum_free=0);s=app.state.service
    blob,_=fixture_blob();source=s.import_file(blob,'本期机制.xlsx');o=source['smart_import']['options'][0]
    m=s.mapping(MappingInput(artifact_id=source['artifact_id'],sheet=o['sheet'],block_id=o['block_id'],
        start_row=o['start_row'],end_row=o['end_row'],columns=o['columns'],row_numbers=[2],
        confirmed=True,blank_discounts_zero=True,blank_gifts_none=True,calculation_confirmed=True),save=True)
    p=s.plan(plan(entries=m['entries'],artifact_ids=[source['artifact_id']],mapping_id=m['id'],modules=['coupon']))
    r=s.start(p['id']);s.finish(r['id'])
    f=next(f for f in s.store.list('finding') if f['run_id']==r['id']);s.action(f['id'],'ACKNOWLEDGED')
    with zipfile.ZipFile(io.BytesIO(s.package(r['id']))) as z:
        assert z.read('objects/'+source['artifact_id'])==blob
        assert json.loads(z.read('mappings.json'))[0]['mapping']['columns']==o['columns']
        context=json.loads(z.read('audit-context.json'))
        assert any(e['action']=='INPUT_IMPORTED' for e in context['preparation_events'])
        assert any(e['action']=='MAPPING_CONFIRMED' for e in context['preparation_events'])
        assert context['findings'][0]['actions'][-1]['action']=='ACKNOWLEDGED'
        manifest=json.loads(z.read('manifest.json'))
        assert all(digest(z.read(n))==sha for n,sha in manifest['files'].items())
    assert (tmp_path/'audits'/r['id']/'objects'/source['artifact_id']).read_bytes()==blob


def test_save_failure_retry_does_not_duplicate_confirmation(tmp_path,monkeypatch):
    s=create_app(tmp_path,background=False,minimum_free=0).state.service
    rid,fs=finished(s,1);save=s.save_audit
    def fail(_): raise OSError('disk error')
    monkeypatch.setattr(s,'save_audit',fail)
    with pytest.raises(OSError):s.action(fs[0]['id'],'ACKNOWLEDGED')
    monkeypatch.setattr(s,'save_audit',save);s.action(fs[0]['id'],'ACKNOWLEDGED')
    assert len(s.store.get('finding',fs[0]['id'])['actions'])==1
