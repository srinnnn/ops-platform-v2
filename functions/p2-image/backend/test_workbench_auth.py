from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie
import http.client
import json
from http.client import HTTPConnection
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlencode
import sys
sys.path.insert(0,str(Path(__file__).parent/'image_naming_ui'))
from workbench_auth import AccessControl, AuthStore
from brand_registry import Gateway, Registry
from types import SimpleNamespace

class AuthTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.db=Path(self.temp.name)/'accounts.sqlite'
        grants=Path(self.temp.name)/'grants.json'
        grants.write_text(json.dumps({'version':1,'users':{'admin':['DEMO','RIVER'],'worker':['DEMO','RIVER']}}))
        self.env=patch.dict(os.environ,{'DAM_AUTH_REQUIRED':'1','DAM_AUTH_DB':str(self.db),'DAM_COOKIE_SECURE':'0','DAM_PUBLIC_ORIGIN':'','DAM_BRAND_ACCESS_FILE':str(grants),'PORTAL_SSO_URL':''})
        self.env.start();self.addCleanup(self.env.stop)
        self.access=AccessControl();self.store=self.access.store
        self.store.set_user('admin','test-password-123','admin')
        self.store.set_user('worker','test-password-456','member')
        access=self.access
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args): pass
            def do_GET(self):
                if not access.handle(self): access.json(self,200,{'ok':True})
            def do_POST(self):
                if not access.handle(self): access.json(self,200,{'ok':True})
        self.http=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        self.registry=Registry(Path(self.temp.name)/'brands')
        self.registry.add('示例甲','DEMO')
        self.registry.add('示例乙','RIVER')
        self.http.gateway=Gateway(SimpleNamespace(),__file__,self.registry)
        self.thread=threading.Thread(target=self.http.serve_forever,daemon=True);self.thread.start()
        self.addCleanup(self.close_server)
        self.origin='http://127.0.0.1:'+str(self.http.server_port)

    def close_server(self):
        self.http.shutdown();self.http.server_close();self.thread.join(5)

    def request(self,method,path,cookie='',body=None,origin=None):
        conn=http.client.HTTPConnection('127.0.0.1',self.http.server_port,timeout=10)
        headers={'Cookie':cookie}
        if 'brand=' not in path: headers['X-Brand-Code']='DEMO'
        if method=='POST':
            headers['Origin']=origin or self.origin
            headers['Content-Type']='application/x-www-form-urlencoded'
        conn.request(method,path,body,headers)
        response=conn.getresponse();result=(response.status,response.getheaders(),response.read());conn.close();return result

    def login(self,username='worker',password='test-password-456'):
        status,headers,body=self.request('GET','/login')
        nonce=re.search(rb'name="csrf" value="([^"]+)"',body).group(1).decode()
        cookie=next(v.split(';')[0] for k,v in headers if k=='Set-Cookie')
        status,headers,body=self.request('POST','/auth/login',cookie,urlencode({'username':username,'password':password,'csrf':nonce,'brand':'DEMO'}))
        self.assertEqual(status,303)
        return next(v.split(';')[0] for k,v in headers if k=='Set-Cookie' and v.startswith('dam_session='))

    def test_anonymous_api_and_images_blocked(self):
        for path in ['/api/brands','/api/vector/image?filename=a.jpg','/api/config','/dam/api/health']:
            self.assertEqual(self.request('GET',path)[0],401)
        self.assertEqual(self.request('GET','/')[0],303)
        self.assertEqual(self.request('GET','/healthz')[0],200)

    def test_member_cannot_modify_but_can_search_and_export(self):
        cookie=self.login()
        for path in ['/api/vector/build','/api/catalog/run','/api/price/import','/api/brands/add','/dam/api/upload']:
            self.assertEqual(self.request('POST',path,cookie,'x=1')[0],403)
        for path in ['/api/vector/search','/api/collage/download','/api/wireframe/download','/api/product-list/download']:
            self.assertEqual(self.request('POST',path,cookie,'x=1')[0],200)
        self.assertEqual(self.request('GET','/api/vector/image',cookie)[0],200)

    def test_admin_cookie_attributes_and_logout_revokes(self):
        cookie=self.login('admin','test-password-123')
        self.assertEqual(self.request('POST','/api/catalog/run',cookie,'x=1')[0],200)
        self.assertEqual(self.request('POST','/auth/logout',cookie,'x=1')[0],303)
        self.assertEqual(self.request('GET','/api/config',cookie)[0],401)
        self.access.secure=True
        flags=self.access.cookie('dam_session','value',10)
        for flag in ['Secure','HttpOnly','SameSite=Strict']: self.assertIn(flag,flags)

    def test_management_pages_require_admin(self):
        member = self.login()
        admin = self.login('admin', 'test-password-123')
        for path in ['/admin', '/admin/', '/admin/?brand=DEMO', '/?view=admin',
                     '/admin/vector-status/', '/library-status.html', '/api/admin/library-status']:
            self.assertEqual(self.request('GET', path, member)[0], 403, path)
            self.assertEqual(self.request('GET', path, admin)[0], 200, path)
        self.assertEqual(self.request('GET', '/', member)[0], 200)

    def test_forged_session_and_cross_origin_rejected(self):
        self.assertEqual(self.request('GET','/api/config','dam_session=forged')[0],401)
        cookie=self.login()
        self.assertEqual(self.request('POST','/api/vector/search',cookie,'x=1','https://foreign.example')[0],403)
        self.assertEqual(self.request('POST','/auth/login','',urlencode({'username':'worker','password':'test-password-456'}))[0],400)

    def test_password_reset_and_disable_revoke_existing_sessions(self):
        cookie=self.login()
        self.store.set_user('worker','new-test-password','member',reset=True)
        self.assertEqual(self.request('GET','/api/config',cookie)[0],401)
        cookie=self.login(password='new-test-password')
        self.store.disable('worker')
        self.assertEqual(self.request('GET','/api/config',cookie)[0],401)
        with self.assertRaises(ValueError): self.store.disable('admin')

    def test_expired_session_rejected_and_passwords_are_hashed(self):
        cookie=self.login()
        with self.store.connect() as db:
            db.execute('UPDATE sessions SET expires=0')
            salt,digest=db.execute("SELECT salt,digest FROM users WHERE username='worker'").fetchone()
        self.assertNotEqual(digest,'test-password-456');self.assertEqual(len(salt),32)
        self.assertEqual(self.request('GET','/api/config',cookie)[0],401)

    def test_rate_limit_and_duplicate_accounts(self):
        with self.store.connect() as db:
            import time
            db.execute('INSERT INTO attempts VALUES (?,?,?)',('user:worker',8,time.time()+900))
        self.assertIsNone(self.store.login('worker','test-password-456'))
        with self.assertRaises(ValueError): self.store.set_user('worker','test-password-456','admin')

    def test_real_workbench_guards_before_brand_gateway(self):
        from image_naming_ui import server
        http=server.Workbench(('127.0.0.1',0))
        http.gateway=Gateway(http,server.__file__,self.registry)
        thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
        try:
            for path,status in [('/api/vector/image?brand=RIVER',401),('/api/brands?brand=DEMO',401),('/?brand=DEMO',303),('/healthz',200),('/login?brand=DEMO',200),('/api/config',400)]:
                conn=HTTPConnection('127.0.0.1',http.server_port,timeout=10)
                conn.request('GET',path)
                response=conn.getresponse()
                self.assertEqual(response.status,status,path)
                response.read();conn.close()
        finally:
            http.shutdown();http.server_close();thread.join(5)

if __name__=='__main__': unittest.main()
