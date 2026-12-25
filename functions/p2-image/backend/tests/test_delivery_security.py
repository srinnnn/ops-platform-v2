"""Real HTTP regressions for the imported delivery's security boundaries."""
import http.client
import importlib.util
import json
from pathlib import Path
import re
import sys
import threading
from urllib.parse import urlencode
import uuid

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'image_naming_ui'))
from brand_registry import Registry


@pytest.fixture
def service(tmp_path, monkeypatch):
    grants = tmp_path / 'grants.json'
    grants.write_text(json.dumps({'version':1,'users':{
        'admin.test':['DEMO','TEST'], 'member.test':['DEMO']}}))
    for key, value in {'DAM_AUTH_REQUIRED':'1', 'PORTAL_SSO_URL':'',
                       'DAM_AUTH_DB':str(tmp_path / 'auth.sqlite'),
                       'DAM_BRAND_ACCESS_FILE':str(grants), 'DAM_PUBLIC_ORIGIN':'',
                       'DAM_SHARED_MANAGEMENT':'0','DAM_COOKIE_SECURE':'0'}.items():
        monkeypatch.setenv(key,value)
    registry = Registry(tmp_path / 'runtime')
    registry.add('示例甲','DEMO')
    registry.add('Test brand','TEST')
    source = ROOT / 'image_naming_ui/server.py'
    spec = importlib.util.spec_from_file_location('_security_'+uuid.uuid4().hex, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    server = module.Workbench(('127.0.0.1',0), registry=registry)
    for name,role in [('admin.test','admin'),('member.test','member')]:
        server.access.store.set_user(name,'SyntheticPassword123',role)
    thread = threading.Thread(target=server.serve_forever,daemon=True)
    thread.start()
    yield server, grants
    server.gateway.close(); server.shutdown(); server.server_close(); thread.join(5)


def request(service, method, path, body=None, headers=None):
    server,_ = service
    conn = http.client.HTTPConnection('127.0.0.1',server.server_port,timeout=10)
    headers = dict(headers or {})
    if 'brand=' not in path:
        headers.setdefault('X-Brand-Code','DEMO')
    conn.request(method,path,body,headers)
    response = conn.getresponse()
    result = response.status,response.getheaders(),response.read()
    conn.close()
    return result


def login(service, username='member.test'):
    status,heads,body = request(service,'GET','/login')
    assert status == 200
    nonce = re.search(rb'name="csrf" value="([^"]+)"',body).group(1).decode()
    cookie = next(v.split(';')[0] for k,v in heads if k.lower()=='set-cookie')
    status,heads,_ = request(service,'POST','/auth/login',urlencode({
        'username':username,'password':'SyntheticPassword123','csrf':nonce,'brand':'DEMO'}),
        {'Cookie':cookie,'Origin':origin(service),'Content-Type':'application/x-www-form-urlencoded'})
    assert status == 303
    return next(v.split(';')[0] for k,v in heads if k.lower()=='set-cookie' and v.startswith('dam_session='))


def origin(service): return f'http://127.0.0.1:{service[0].server_port}'


@pytest.mark.parametrize('route', ['/api/catalog/file','/api/huopan/file','/api/price/file','/api/dam/file'])
def test_put_requires_session_role_and_token(service, route):
    server,_ = service
    member = login(service)
    admin = login(service,'admin.test')
    status,_,data = request(service,'GET','/api/config',headers={'Cookie':admin})
    assert status == 200
    heads = {'Origin':origin(service),'X-Workbench-Token':json.loads(data)['token']}
    path = route+'?name=invalid.txt'
    assert request(service,'PUT',path,b'x',heads)[0] == 401
    assert request(service,'PUT',path,b'x',{**heads,'Cookie':member})[0] == 403
    assert request(service,'PUT',path,b'x',{**heads,'Cookie':admin,'X-Workbench-Token':'invalid'})[0] == 403
    # Only an authorized admin reaches the file-format validator.
    assert request(service,'PUT',path,b'x',{**heads,'Cookie':admin})[0] == 400
    assert request(service,'PUT',path,b'x',{**heads,'Cookie':admin,'Origin':'https://evil.invalid'})[0] == 403


def test_brand_grants_filter_lists_and_revoke_existing_sessions(service):
    cookie = login(service)
    heads = {'Cookie':cookie}
    assert request(service,'GET','/api/config?brand=TEST',headers=heads)[0] == 403
    status,_,body = request(service,'GET','/api/brands',headers=heads)
    assert status == 200 and [b['code'] for b in json.loads(body)['brands']] == ['DEMO']
    service[1].write_text('{"version":1,"users":{}}')
    assert request(service,'GET','/api/config',headers=heads)[0] == 403
    assert request(service,'GET','/api/vector/image?brand=DEMO&filename=old.jpg',headers=heads)[0] == 403
    assert request(service,'POST','/auth/logout',headers={**heads,'Origin':origin(service)})[0] == 303


def test_missing_or_malformed_grants_fail_closed(service):
    heads = {'Cookie':login(service)}
    service[1].write_text('not-json')
    assert request(service,'GET','/api/config',headers=heads)[0] == 503
    service[1].unlink()
    assert request(service,'GET','/api/config',headers=heads)[0] == 503


def test_favicon_does_not_rotate_login_csrf_cookie(service):
    status,heads,_ = request(service,'GET','/favicon.ico')
    assert status == 204
    assert not any(key.lower()=='set-cookie' for key,_ in heads)


def test_admin_has_no_implicit_global_brand_permission(service):
    heads = {'Cookie':login(service,'admin.test')}
    service[1].write_text('{"version":1,"users":{"admin.test":["DEMO"]}}')
    assert request(service,'GET','/api/config?brand=TEST',headers=heads)[0] == 403
    assert request(service,'GET','/api/brands/management',headers=heads)[0] == 403
    assert request(service,'GET','/api/admin/library-status',headers=heads)[0] == 403


def test_legacy_sso_identity_also_requires_explicit_brand_grants(service):
    server,_ = service
    server.access.sso_url = 'http://synthetic.invalid'
    server.access.portal_request = lambda *_: (200,{'issuer':'brand-business-platform',
        'service':'dam','username':'member.test','role':'member'})
    heads = {'Cookie':'portal_auth=synthetic-token'}
    assert request(service,'GET','/api/config',headers=heads)[0] == 200
    assert request(service,'GET','/api/config?brand=TEST',headers=heads)[0] == 403
