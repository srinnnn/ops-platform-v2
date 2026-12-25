"""用真实 HTTP 登录验证品牌回跳及角色权限，不读取业务数据。"""
import http.client
import http.server
import json
import re
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest

sys.path.insert(0, str(Path(__file__).parents[1]))
sys.path.insert(0, str(Path(__file__).parents[1] / 'image_naming_ui'))
from brand_registry import Gateway, Registry
from workbench_auth import AccessControl


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv('DAM_AUTH_REQUIRED', '1')
    monkeypatch.setenv('DAM_AUTH_DB', str(tmp_path / 'accounts.sqlite'))
    grants = tmp_path / 'grants.json'
    grants.write_text(json.dumps({'version':1,'users':{
        username:['DEMO','RIVER'] for username in ['admin.test','member.test','test.user']}}))
    monkeypatch.setenv('DAM_BRAND_ACCESS_FILE', str(grants))
    monkeypatch.setenv('PORTAL_SSO_URL', '')
    monkeypatch.setenv('DAM_PORTAL_URL', 'http://127.0.0.1:19104/')
    registry = Registry(tmp_path / 'brands')
    registry.add('示例甲','DEMO')
    registry.add('示例乙', 'RIVER')
    access = AccessControl()
    access.store.set_user('admin.test', 'AdminPassword123', 'admin')
    access.store.set_user('member.test', 'MemberPassword123', 'member')

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if access.handle(self): return
            access.json(self, 200, {'brand': self.server.gateway.selected(self)})
        do_POST = do_GET
        def log_message(self, *args): pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.gateway = Gateway(SimpleNamespace(), __file__, registry)
    server.access = access
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server
    server.shutdown(); server.server_close(); thread.join()


def request(server, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection('127.0.0.1', server.server_port)
    conn.request(method, path, body, headers or {})
    result = conn.getresponse()
    status, pairs, data = result.status, dict(result.getheaders()), result.read()
    pairs['cookies'] = [value for key,value in result.getheaders() if key.lower()=='set-cookie']
    conn.close()
    return status, pairs, data


def logged_in(server, username='member.test', brand='RIVER'):
    status, headers, data = request(server, 'GET', '/login?brand=' + brand)
    assert status == 200
    csrf = re.search(r'name="csrf" value="([^"]+)"', data.decode())[1]
    assert f'name="brand" value="{brand}"' in data.decode()
    cookie = headers['Set-Cookie'].split(';')[0]
    password = 'AdminPassword123' if username == 'admin.test' else 'MemberPassword123'
    body = urlencode({'username': username, 'password': password, 'csrf': csrf, 'brand': brand})
    status, headers, _ = request(server, 'POST', '/auth/login?brand=' + brand, body,
        {'Cookie': cookie, 'Origin': f'http://127.0.0.1:{server.server_port}', 'Content-Type': 'application/x-www-form-urlencoded'})
    assert status == 303
    assert headers['Location'] == '/?brand=' + brand
    return next(value.split(';')[0] for value in headers['cookies'] if value.startswith('dam_session='))


def test_brand_round_trip_and_unknown_rejection(server):
    status, headers, _ = request(server, 'GET', '/?brand=RIVER')
    assert status == 303 and headers['Location'] == '/login?brand=RIVER'
    logged_in(server)
    assert request(server, 'GET', '/api/config')[0] == 400
    assert request(server, 'GET', '/login')[0] == 400
    assert request(server, 'GET', '/?brand=RIVER', headers={'X-Brand-Code':'DEMO'})[0] == 400
    for value in ['UNKNOWN', '', 'DEMO&brand=RIVER']:
        assert request(server, 'GET', '/?brand=' + value)[0] == 400
    assert request(server, 'GET', '/api/config?brand=UNKNOWN')[0] == 400


def test_posted_brand_cannot_redirect_outside_registry(server):
    status, headers, data = request(server, 'GET', '/login?brand=DEMO')
    csrf = re.search(r'name="csrf" value="([^"]+)"', data.decode())[1]
    body = urlencode({'username':'member.test','password':'MemberPassword123','csrf':csrf,'brand':'https://evil.example'})
    assert request(server, 'POST', '/auth/login?brand=DEMO', body, {'Cookie':headers['Set-Cookie'].split(';')[0],
        'Origin':f'http://127.0.0.1:{server.server_port}','Content-Type':'application/x-www-form-urlencoded'})[0] == 400


def test_brand_directories_are_distinct_and_empty(server):
    registry = server.gateway.registry
    assert registry.data_dir('DEMO') != registry.data_dir('RIVER')
    assert list(registry.data_dir('RIVER').iterdir()) == []
    handler = SimpleNamespace(path='/api/config?brand=RIVER', headers={'X-Brand-Code':'DEMO'})
    with pytest.raises(ValueError, match='不一致'):
        server.gateway.selected(handler)


def test_member_and_admin_permissions_and_independent_brand_tabs(server):
    member_cookie = logged_in(server)
    headers = {'Cookie': member_cookie, 'Origin':f'http://127.0.0.1:{server.server_port}'}
    for brand in ['DEMO', 'RIVER']:
        status, _, payload = request(server, 'GET', '/auth/me?brand=' + brand, headers=headers)
        assert status == 200 and json.loads(payload)['brand'] == brand
    assert request(server, 'POST', '/api/brands/add?brand=RIVER', headers=headers)[0] == 403
    assert request(server, 'POST', '/api/vector/search?brand=RIVER', headers=headers)[0] == 200
    admin_cookie = logged_in(server, 'admin.test')
    assert request(server, 'POST', '/api/brands/add?brand=RIVER', headers={**headers, 'Cookie':admin_cookie})[0] == 200
    assert request(server, 'POST', '/auth/logout?brand=RIVER', headers=headers)[0] == 303
    assert request(server, 'GET', '/auth/me?brand=RIVER', headers=headers)[0] == 401


def test_portal_member_same_session_both_brands_and_logout(server):
    access = server.access
    access.sso_url = 'http://portal.internal:8000'
    access.sso_key = 'x' * 48
    active = {'value': True}
    def portal_call(path, payload):
        if not active['value'] or payload.get('token') != 'portal-token': return 401, {}
        if path == '/internal/auth/logout':
            active['value'] = False
            return 204, {}
        return 200, {'issuer':'brand-business-platform','service':'dam','subject':'7',
                     'username':'test.user','role':'member',
                     'csrf_hash':__import__('hashlib').sha256(b'csrf-value').hexdigest()}
    access.portal_request = portal_call
    headers = {'Cookie':'portal_auth=portal-token; portal_csrf=csrf-value',
               'Origin':f'http://127.0.0.1:{server.server_port}'}
    for brand in ('DEMO','RIVER'):
        status, _, payload = request(server,'GET','/auth/me?brand='+brand,headers=headers)
        assert status == 200 and json.loads(payload)['brand'] == brand
        assert request(server,'POST','/api/vector/search?brand='+brand,headers=headers)[0] == 200
        assert request(server,'POST','/api/product-list/download?brand='+brand,headers=headers)[0] == 200
        assert request(server,'POST','/api/huopan/boards/active?brand='+brand,headers=headers)[0] == 200
        assert request(server,'POST','/api/brands/add?brand='+brand,headers=headers)[0] == 403
    assert request(server,'POST','/auth/logout?brand=DEMO',headers=headers)[0] == 303
    assert request(server,'GET','/auth/me?brand=RIVER',headers=headers)[0] == 401
