import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from biore_review.api import create_app
from biore_review.store import Store,IntegrityError
from test_core import plan


def test_slow_backup_keeps_status_responsive_and_hides_unfinished_report(tmp_path,monkeypatch):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    service=app.state.service;store=app.state.store
    original=store.backup;entered=threading.Event();release=threading.Event()
    def backup(progress=None):
        def slow(done,total):
            if progress:progress(done,total)
            if done==0:
                entered.set()
                assert release.wait(10)
        return original(progress=slow)
    monkeypatch.setattr(store,'backup',backup)
    headers={'Authorization':'Bearer testtoken'}
    with TestClient(app) as c,ThreadPoolExecutor(max_workers=2) as pool:
        p=service.plan(plan());r=service.start(p['id'])
        future=pool.submit(service.finish,r['id'])
        try:
            assert entered.wait(5)
            response=pool.submit(c.get,f"/api/v1/runs/{r['id']}/status",headers=headers).result(timeout=2)
            current=response.json()
            assert current['status']=='RUNNING' and not current.get('report')
            assert current['progress']['stage']=='backup'
            assert c.post('/api/v1/shutdown',headers=headers).status_code==400
            with pytest.raises(ValueError,match='已有运行任务'):service.start(p['id'])
        finally:release.set()
        assert future.result(timeout=5)['status']=='COMPLETED'
        assert c.get(f"/api/v1/runs/{r['id']}/status",headers=headers).json()['report']


def test_backup_snapshot_stays_consistent_while_new_artifact_is_written(tmp_path):
    store=Store(tmp_path,minimum_free=0)
    first=store.object(b'first','first.txt');added=[]
    def progress(done,total):
        if done==0:added.append(store.object(b'after snapshot','later.txt'))
    name=store.backup(progress=progress)
    snapshot=tmp_path/'backups'/name
    manifest=json.loads((snapshot/'manifest.json').read_text(encoding='utf-8'))
    assert [a['id'] for a in manifest['artifacts']]==[first]
    assert not (snapshot/'objects'/added[0]).exists()
    restored=Store(snapshot,minimum_free=0)
    assert restored.read_object(first)==b'first'
    restored.db.close();store.db.close()


def test_backup_object_corruption_still_stops_audited_completion(tmp_path):
    store=Store(tmp_path,minimum_free=0)
    sha=store.object(b'original','evidence.txt')
    (tmp_path/'objects'/sha).write_bytes(b'changed')
    with pytest.raises(IntegrityError,match='证据缺失或已更改'):store.backup()
    store.db.close()


def test_restart_resumes_pending_backup_before_showing_report(tmp_path):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    with TestClient(app):
        p=app.state.service.plan(plan());r=app.state.service.start(p['id'])
        finished=app.state.service.finish(r['id'])
        finished['finalization']={'stage':'backup','done':0,'total':1}
        app.state.store.put('run',r['id'],finished,'TEST_INTERRUPTED_BACKUP',r['id'])
    reopened=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    with TestClient(reopened):
        saved=reopened.state.store.get('run',r['id'])
        assert saved['finalization']['stage']=='complete' and saved['report']


def test_maintenance_does_not_block_http_event_loop(tmp_path,monkeypatch):
    app=create_app(tmp_path,'testtoken',background=True,minimum_free=0)
    entered=threading.Event();release=threading.Event()
    def slow_tick():
        entered.set()
        assert release.wait(10)
    monkeypatch.setattr(app.state.service,'tick',slow_tick)
    with TestClient(app) as c,ThreadPoolExecutor(max_workers=1) as pool:
        try:
            assert entered.wait(7)
            assert pool.submit(c.get,'/api/v1/health').result(timeout=2).status_code==200
        finally:release.set()
