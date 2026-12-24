from contextlib import closing

from fastapi.testclient import TestClient
from p4 import platform
from p4.platform import create_app

def test_core_auth_dependency_failure_is_not_denial_or_task_creation(core,tmp_path,monkeypatch):
    monkeypatch.setattr(platform, "TOOLS", frozenset({"synthetic"}))
    app=create_app(core['url'],tmp_path/'p4',{'operator':'user'})
    with closing(app.state.store.db), TestClient(app) as client:
        headers={'X-P4-Identity':'operator','Idempotency-Key':'stable-request'}
        body={'tool':'synthetic','brand_id':core['brand'],'shop_id':'synthetic','application_id':'p4-review','operation':'review','standard_sha256':'a'*64}
        core['control']('fail-auth')
        response=client.post('/api/p4/v1/tasks',headers=headers,json=body)
        assert response.status_code==503,response.text
        assert response.json()['detail']=='CORE_IDENTITY_UNAVAILABLE'
        assert app.state.store.db.execute('SELECT COUNT(*) FROM tasks').fetchone()[0]==0
        core['control']('recover-auth')
        first=client.post('/api/p4/v1/tasks',headers=headers,json=body)
        assert first.status_code==201,first.text
        replay=client.post('/api/p4/v1/tasks',headers=headers,json=body)
        assert replay.json()['task_id']==first.json()['task_id']
        assert app.state.store.db.execute('SELECT COUNT(*) FROM tasks').fetchone()[0]==1
