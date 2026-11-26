"""Only the authenticated local UI can request an idle application's normal exit."""
from datetime import datetime,timedelta,timezone
from fastapi.testclient import TestClient
from biore_review.api import create_app
from test_collectors import UI,pair,setup_run


def test_exit_requires_ui_idle_state_and_records_request(tmp_path,monkeypatch):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0);called=[]
    monkeypatch.setattr(app.state.service,'deliver_alerts',lambda:None)
    app.state.request_shutdown=lambda:called.append('normal_exit')
    with TestClient(app) as c:
        collector=pair(c)
        assert c.post('/api/v1/shutdown',headers=collector).status_code==403
        assert c.post('/api/v1/shutdown').status_code==401
        _,run=setup_run(c,['calculation'])
        assert c.post('/api/v1/shutdown',headers=UI).status_code==400
        assert called==[]
        c.post(f'/api/v1/runs/{run}/finish',headers=UI)
        response=c.post('/api/v1/shutdown',headers=UI)
        assert response.status_code==200 and response.json()['status']=='exiting'
        assert called==['normal_exit']
        assert c.post('/api/v1/runs',headers=UI,json={'plan_id':'no-new-run-during-exit'}).status_code==409
        assert c.post('/api/v1/shutdown',headers=UI).status_code==200
        assert called==['normal_exit']
        assert sum(e['action']=='LOCAL_PROGRAM_EXIT_REQUESTED' for e in app.state.store.events())==1


def test_active_monitor_also_prevents_exit(tmp_path):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0);called=[];app.state.request_shutdown=lambda:called.append(1)
    with TestClient(app) as c:
        _,pid=setup_run(c,['calculation'],start=False)
        m={'id':'legacy-monitor','plan_id':pid,'state':'ACTIVE'}
        app.state.store.put('monitor',m['id'],m,'TEST_LEGACY_MONITOR')
        assert c.post('/api/v1/shutdown',headers=UI).status_code==400 and called==[]
        c.post(f"/api/v1/monitor-sessions/{m['id']}/stop",headers=UI)
        assert c.post('/api/v1/shutdown',headers=UI).status_code==200 and called==[1]


def test_missing_exit_callback_is_reported_without_fake_exit(tmp_path):
    app=create_app(tmp_path,'testtoken',background=False,minimum_free=0)
    with TestClient(app) as c:
        assert c.post('/api/v1/shutdown',headers=UI).status_code==409
        assert app.state.shutdown_requested is False
