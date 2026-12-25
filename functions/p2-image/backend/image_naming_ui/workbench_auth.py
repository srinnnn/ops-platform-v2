"""Optional server-side accounts and sessions. Enable before public exposure."""
from contextlib import closing
import argparse
import getpass
import hashlib
import hmac
import html
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time
from urllib.parse import parse_qs, urlsplit, urlencode
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from core_auth import CoreAccess

ITERATIONS = 600_000
SESSION_SECONDS = 8 * 60 * 60
COOKIE = 'dam_session'
MEMBER_POSTS = frozenset({
    '/api/vector/search', '/api/vector/image-search', '/api/collage/export',
    '/api/collage/download', '/api/wireframe/download',
    '/api/product-list/preview', '/api/product-list/download',
    '/api/huopan/boards/active',
})
MEMBER_GETS = frozenset({
    '/api/config', '/api/brands', '/api/huopan/themes', '/api/huopan/boards',
    '/api/vector/status', '/api/vector/filters', '/api/vector/image', '/api/price/status',
})

class AuthStore:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS users (
                    username TEXT PRIMARY KEY, salt TEXT NOT NULL, digest TEXT NOT NULL,
                    role TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS attempts (
                    bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires REAL NOT NULL);
            ''')
        if os.name != 'nt': self.path.chmod(0o600)

    def connect(self):
        # Closing connections matters for Windows tests and many short requests.
        return _Connection(self.path)

    def set_user(self, username, password, role, *, reset=False):
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{2,63}', username):
            raise ValueError('账号需为3至64位字母、数字、下划线、点或短横线')
        if role not in {'admin', 'member'}: raise ValueError('角色无效')
        if not 12 <= len(password) <= 128: raise ValueError('密码需要12至128个字符')
        salt = secrets.token_hex(16)
        digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), ITERATIONS).hex()
        with self.connect() as db:
            if not reset and db.execute('SELECT 1 FROM users WHERE username=?', (username,)).fetchone():
                raise ValueError('账号已存在；修改密码请使用 reset 命令')
            db.execute('INSERT OR REPLACE INTO users VALUES (?,?,?,?,1)', (username, salt, digest, role))
            db.execute('DELETE FROM sessions WHERE username=?', (username,))
            db.execute('DELETE FROM attempts WHERE bucket=?', ('user:' + username,))

    def disable(self, username):
        with self.connect() as db:
            row=db.execute('SELECT role,enabled FROM users WHERE username=?',(username,)).fetchone()
            if not row: raise ValueError('账号不存在')
            if row == ('admin',1) and db.execute("SELECT COUNT(*) FROM users WHERE role='admin' AND enabled=1").fetchone()[0] <= 1:
                raise ValueError('不能禁用最后一个管理员')
            db.execute('UPDATE users SET enabled=0 WHERE username=?', (username,))
            db.execute('DELETE FROM sessions WHERE username=?', (username,))

    def login(self, username, password):
        now=time.time()
        # Global and per-account counters are shared by all brand runtimes.
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('DELETE FROM attempts WHERE expires<=?', (now,))
            for bucket, limit, window in [('global',60,60), ('user:'+username,8,900)]:
                row=db.execute('SELECT count FROM attempts WHERE bucket=?',(bucket,)).fetchone()
                if row and row[0] >= limit: return None
                db.execute('INSERT INTO attempts VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1',(bucket,now+window))
            row=db.execute('SELECT salt,digest,role,enabled FROM users WHERE username=?',(username,)).fetchone()
        salt=row[0] if row else '00'*16
        actual=hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), ITERATIONS).hex()
        if not row or not hmac.compare_digest(actual,row[1]) or not row[3]: return None
        token=secrets.token_urlsafe(32)
        with self.connect() as db:
            db.execute('DELETE FROM attempts WHERE bucket=?',('user:'+username,))
            db.execute('DELETE FROM sessions WHERE expires<=?',(now,))
            db.execute('INSERT INTO sessions VALUES (?,?,?)',(self.token_hash(token),username,now+SESSION_SECONDS))
        return token

    @staticmethod
    def token_hash(token): return hashlib.sha256(token.encode()).hexdigest()

    def session(self, token):
        if not token: return None
        with self.connect() as db:
            row=db.execute('''SELECT users.username,users.role FROM sessions JOIN users USING(username)
                WHERE token_hash=? AND expires>? AND enabled=1''',(self.token_hash(token),time.time())).fetchone()
        return {'username':row[0],'role':row[1]} if row else None

    def logout(self, token):
        with self.connect() as db: db.execute('DELETE FROM sessions WHERE token_hash=?',(self.token_hash(token),))

class _Connection:
    def __init__(self,path): self.path=path
    def __enter__(self): self.db=sqlite3.connect(self.path,timeout=15); return self.db
    def __exit__(self,kind,value,traceback):
        try:
            if kind: self.db.rollback()
            else: self.db.commit()
        finally: self.db.close()

class AccessControl:
    def __init__(self):
        if os.environ.get('DAM_SHARED_MANAGEMENT','0') == '1':
            raise ValueError('DAM_SHARED_MANAGEMENT=1 已停用；请明确分配管理员角色与品牌授权')
        self.shared_management=False
        self.sso_url=os.environ.get('PORTAL_SSO_URL','').rstrip('/')
        self.sso_key=os.environ.get('PORTAL_SSO_SERVICE_KEY','')
        self.core = CoreAccess.from_environment()
        if self.core and self.sso_url:
            raise ValueError('Core access and Portal SSO cannot both be enabled')
        if self.sso_url and (not self.sso_url.startswith('http://') or len(self.sso_key)<32):
            raise ValueError('Portal SSO requires private URL and service key')
        self.enabled=os.environ.get('DAM_AUTH_REQUIRED')=='1' or bool(self.sso_url or self.core)
        self.secure=os.environ.get('DAM_COOKIE_SECURE')=='1'
        self.store=AuthStore(os.environ.get('DAM_AUTH_DB','/data/auth/accounts.sqlite')) if self.enabled and not (self.sso_url or self.core) else None

    def portal_request(self,path,payload):
        request=Request(self.sso_url+path,data=json.dumps(payload).encode(),method='POST',
                        headers={'Content-Type':'application/json','X-Portal-Service-Key':self.sso_key})
        try:
            with urlopen(request,timeout=3) as result:
                return result.status, json.load(result) if result.status!=204 else {}
        except HTTPError as error:
            return error.code,{}
        except (URLError,TimeoutError,OSError,ValueError):
            return 503,{}

    def portal_location(self,brand,login=False):
        portal=os.environ.get('DAM_PORTAL_URL','http://127.0.0.1:19104/').rstrip('/')+'/'
        parsed=urlsplit(portal)
        if parsed.scheme not in {'http','https'} or not parsed.hostname or parsed.username or parsed.password or re.search(r'[\s\\]',portal):
            raise ValueError('中台地址无效')
        if login:
            return portal+'?'+urlencode({'return_brand':brand,'return_app':'dam'})+'#/login'
        return portal

    def handle_portal(self,handler,path,brand):
        cookies=self.cookies(handler)
        token=cookies.get('portal_auth','')
        if handler.command in {'POST','PUT','PATCH','DELETE'} and not self.same_origin(handler):
            self.json(handler,403,{'error':'请求来源无效'}); return True
        if path=='/auth/login':
            self.json(handler,403,{'error':'请从品牌中台统一登录'}); return True
        status,user=self.portal_request('/internal/auth/session',{'token':token}) if token else (401,{})
        if status!=200:
            if status==503 or status==403:
                self.json(handler,503,{'error':'统一登录服务暂不可用'}); return True
            if path.startswith(('/api/','/dam/','/auth/')) or handler.command!='GET':
                self.json(handler,401,{'error':'请从品牌中台登录'}); return True
            self.send(handler,303,headers=[('Location',self.portal_location(brand,True))]); return True
        if (not isinstance(user,dict) or user.get('issuer')!='brand-business-platform'
                or user.get('service')!='dam' or user.get('role') not in {'member','admin'}
                or not isinstance(user.get('username'),str)
                or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{2,63}',user['username'])):
            self.json(handler,503,{'error':'统一登录服务身份无效'}); return True
        if path=='/login' and handler.command=='GET':
            self.send(handler,303,headers=[('Location','/?'+urlencode({'brand':brand}))]); return True
        if path=='/auth/logout' and handler.command=='POST':
            csrf=cookies.get('portal_csrf','')
            if not csrf or not hmac.compare_digest(hashlib.sha256(csrf.encode()).hexdigest(),user.get('csrf_hash','')):
                self.json(handler,403,{'error':'请求安全校验失败'}); return True
            logout_status,_=self.portal_request('/internal/auth/logout',{'token':token,'csrf':csrf})
            if logout_status!=204:
                self.json(handler,503,{'error':'统一退出失败'}); return True
            self.send(handler,303,headers=[('Location',self.portal_location(brand,True)),
                       ('Set-Cookie',self.cookie('portal_auth','',0)),('Set-Cookie',self.cookie('portal_csrf','',0))]); return True
        if path=='/auth/me' and handler.command=='GET':
            if not self.authorize_brand(handler,user,brand): return True
            self.json(handler,200,{'enabled':True,'username':user['username'],'role':user['role'],
                                   'brand':brand,'portal_url':self.portal_location(brand),
                                   'shared_management':self.shared_management}); return True
        if not self.authorize_brand(handler,user,brand): return True
        if user['role']!='admin' and not self.shared_management:
            if path.rstrip('/') == '/admin' or path.startswith('/admin/') or path == '/library-status.html' or parse_qs(urlsplit(handler.path).query).get('view') == ['admin']:
                self.json(handler,403,{'error':'此页面需要管理员权限'}); return True
            permitted=(handler.command=='POST' and path in MEMBER_POSTS) or (handler.command=='GET' and (path in MEMBER_GETS or not path.startswith(('/api/','/dam/'))))
            if not permitted:
                self.json(handler,403,{'error':'此操作需要管理员权限'}); return True
        handler.auth_user={'username':user['username'],'role':user['role']}
        return False

    @staticmethod
    def cookies(handler):
        try:
            cookie=SimpleCookie(); cookie.load(handler.headers.get('Cookie',''))
            return {key:value.value for key,value in cookie.items()}
        except Exception: return {}

    def send(self, handler, status, body=b'', *, content_type='text/html; charset=utf-8', headers=()):
        if isinstance(body,str): body=body.encode()
        handler.send_response(status)
        handler.send_header('Content-Type',content_type)
        handler.send_header('Content-Length',str(len(body)))
        handler.send_header('Cache-Control','no-store')
        handler.send_header('X-Content-Type-Options','nosniff')
        handler.send_header('X-Frame-Options','DENY')
        handler.send_header('Referrer-Policy','same-origin')
        for key,value in headers: handler.send_header(key,value)
        handler.end_headers(); handler.wfile.write(body)
        # Close rejected requests rather than reusing an unread request body.
        if handler.command in {'POST','PUT','PATCH','DELETE'}: handler.close_connection=True

    def json(self,handler,status,payload):
        self.send(handler,status,json.dumps(payload,ensure_ascii=False),content_type='application/json; charset=utf-8')

    def cookie(self,name,value,age):
        return f'{name}={value}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict'+('; Secure' if self.secure else '')

    def same_origin(self,handler):
        origin=handler.headers.get('Origin','')
        configured=os.environ.get('DAM_PUBLIC_ORIGIN','').rstrip('/')
        if configured: return origin==configured
        parsed=urlsplit(origin)
        return (parsed.scheme in ({'https'} if self.secure else {'http','https'})
                and parsed.netloc==handler.headers.get('Host') and not parsed.path)

    def selected_brand(self, handler, supplied=None):
        """Resolve registered context; authorize_brand checks user grants separately."""
        gateway = handler.server.gateway
        if gateway is None:
            raise ValueError('品牌入口不可用')
        code = supplied if supplied is not None else gateway.selected(handler)
        return gateway.registry.get(code)['code']

    def authorize_brand(self, handler, user, brand):
        """Local adapter: explicit per-user grants, reread on every request.

        Used for local and legacy SSO identities. This is not a Core UAC adapter.
        Missing/malformed configuration fails closed; roles never imply brands.
        """
        try:
            path = os.environ.get('DAM_BRAND_ACCESS_FILE', '')
            if not path: raise ValueError('品牌授权文件未配置')
            config = json.loads(Path(path).read_text('utf-8'))
            if config.get('version') != 1 or not isinstance(config.get('users'), dict):
                raise ValueError('品牌授权配置格式无效')
            grants = config['users'].get(user['username'], [])
            if not isinstance(grants, list) or any(not isinstance(c, str) or not re.fullmatch(r'[A-Z][A-Z0-9]{1,15}', c) for c in grants):
                raise ValueError('品牌授权列表无效')
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            self.json(handler,503,{'error':'品牌授权配置不可用，请联系管理员'}); return False
        if brand not in grants:
            self.json(handler,403,{'error':'没有当前品牌的访问权限'}); return False
        # Cross-brand management operations must not expose ungranted brands.
        path = urlsplit(handler.path).path
        global_routes = {'/api/brands/management','/api/brands/add','/api/brands/settings',
                         '/api/brands/delete','/api/brands/disable','/api/brands/enable',
                         '/api/admin/library-status'}
        if path in global_routes:
            registered = {b['code'] for b in handler.server.gateway.registry.list(True)}
            if user.get('role') != 'admin' or not registered.issubset(grants):
                self.json(handler,403,{'error':'此操作需要全部品牌的管理员授权'}); return False
        handler.allowed_brands = frozenset(grants)
        return True

    def login_page(self,handler,error=False,brand=None):
        brand = self.selected_brand(handler, brand)
        nonce=secrets.token_urlsafe(32)
        template=Path(__file__).with_name('dist').joinpath('login.html').read_text('utf-8')
        body=template.replace('{{csrf}}',html.escape(nonce,quote=True)).replace('{{brand}}',html.escape(brand,quote=True)).replace('{{error}}','登录失败，请检查账号密码或稍后重试' if error else '')
        self.send(handler,401 if error else 200,body,headers=[('Set-Cookie',self.cookie('dam_login',nonce,600))])

    def handle(self,handler):
        """Return True when the request is fully handled or rejected."""
        path=urlsplit(handler.path).path
        if path=='/healthz' and handler.command=='GET':
            self.json(handler,200,{'ok':True}); return True
        # Login page theme is public static CSS, never a business/data route.
        if path=='/brand-theme.css' and handler.command=='GET': return False
        # Browsers request this automatically. Redirecting it to /login would
        # rotate the CSRF cookie behind the already rendered login form.
        if path=='/favicon.ico' and handler.command=='GET':
            self.send(handler,204,content_type='image/x-icon'); return True
        try:
            brand = self.selected_brand(handler)
        except ValueError as error:
            self.json(handler,400,{'error':str(error)}); return True
        if self.core:
            return self.core.handle(self, handler, path, brand, MEMBER_GETS, MEMBER_POSTS)
        if self.sso_url:
            return self.handle_portal(handler,path,brand)
        if not self.enabled:
            if path=='/auth/me': self.json(handler,200,{'enabled':False}); return True
            return False
        cookies=self.cookies(handler); token=cookies.get(COOKIE,'')
        if path=='/login' and handler.command=='GET': self.login_page(handler,brand=brand); return True
        if handler.command in {'POST','PUT','PATCH','DELETE'} and not self.same_origin(handler):
            self.json(handler,403,{'error':'请求来源无效'}); return True
        if path=='/auth/login' and handler.command=='POST':
            try:
                length=int(handler.headers.get('Content-Length','0'))
                if not 0<length<=4096: raise ValueError()
                if not handler.headers.get('Content-Type','').startswith('application/x-www-form-urlencoded'): raise ValueError()
                fields=parse_qs(handler.rfile.read(length).decode('utf-8'))
                posted_brands=fields.get('brand',[])
                if len(posted_brands)!=1: raise ValueError()
                if self.selected_brand(handler,posted_brands[0]) != brand: raise ValueError()
                csrf=fields.get('csrf',[''])[0]
                if not csrf or not hmac.compare_digest(csrf,cookies.get('dam_login','')): raise ValueError()
                username=fields.get('username',[''])[0].strip()
                password=fields.get('password',[''])[0]
                if not 3<=len(username)<=64 or not 1<=len(password)<=128: raise ValueError()
                result=self.store.login(username,password)
                if not result: self.login_page(handler,True,brand=brand); return True
                if not self.authorize_brand(handler,self.store.session(result),brand):
                    self.store.logout(result); return True
                if token: self.store.logout(token)
                self.send(handler,303,headers=[('Location','/?'+urlencode({'brand':brand})),('Set-Cookie',self.cookie(COOKIE,result,SESSION_SECONDS)),('Set-Cookie',self.cookie('dam_login','',0))])
            except (ValueError,UnicodeError): self.json(handler,400,{'error':'登录请求无效，请重新打开登录页'})
            return True
        user=self.store.session(token)
        if not user:
            if path.startswith(('/api/','/dam/','/auth/')) or handler.command!='GET':
                self.json(handler,401,{'error':'请先登录工作台'})
            else: self.send(handler,303,headers=[('Location','/login?'+urlencode({'brand':brand}))])
            return True
        if path=='/auth/logout' and handler.command=='POST':
            self.store.logout(token)
            self.send(handler,303,headers=[('Location','/login?'+urlencode({'brand':brand})),('Set-Cookie',self.cookie(COOKIE,'',0))]); return True
        if path=='/auth/me' and handler.command=='GET':
            if not self.authorize_brand(handler,user,brand): return True
            portal=os.environ.get('DAM_PORTAL_URL','')
            parsed=urlsplit(portal)
            if (parsed.scheme not in {'http','https'} or not parsed.hostname or parsed.username
                    or parsed.password or re.search(r'[\s\\]',portal)):
                portal=''
            self.json(handler,200,{'enabled':True,**user,'brand':brand,'portal_url':portal,
                                   'shared_management':self.shared_management}); return True
        if not self.authorize_brand(handler,user,brand): return True
        if user['role']!='admin' and not self.shared_management:
            if path.rstrip('/') == '/admin' or path.startswith('/admin/') or path == '/library-status.html' or parse_qs(urlsplit(handler.path).query).get('view') == ['admin']:
                self.json(handler,403,{'error':'此页面需要管理员权限'}); return True
            permitted=(handler.command=='POST' and path in MEMBER_POSTS) or (handler.command=='GET' and (path in MEMBER_GETS or not path.startswith(('/api/','/dam/'))))
            if not permitted:
                self.json(handler,403,{'error':'此操作需要管理员权限'}); return True
        handler.auth_user=user
        return False

def main():
    parser=argparse.ArgumentParser(description='Manage DAM accounts; passwords are entered interactively, never on command line')
    parser.add_argument('action',choices=['add','reset','disable','list'])
    parser.add_argument('username',nargs='?')
    parser.add_argument('--role',choices=['admin','member'],default='member')
    parser.add_argument('--database',default=os.environ.get('DAM_AUTH_DB','/data/auth/accounts.sqlite'))
    args=parser.parse_args(); store=AuthStore(args.database)
    if args.action=='list':
        with store.connect() as db:
            for row in db.execute('SELECT username,role,enabled FROM users ORDER BY username'): print(*row)
        return
    if not args.username: parser.error('请填写账号名称')
    if args.action=='disable': store.disable(args.username)
    else:
        if not os.isatty(0): parser.error('请使用交互终端输入密码，例如 docker compose exec workbench ...')
        password=getpass.getpass('请输入密码（至少12个字符，不显示输入）: ')
        if password!=getpass.getpass('请再次输入密码: '): parser.error('两次密码不一致')
        if args.action=='reset':
            with store.connect() as db:
                row=db.execute('SELECT role FROM users WHERE username=?',(args.username,)).fetchone()
            if not row: parser.error('账号不存在')
            role=row[0]
        else: role=args.role
        store.set_user(args.username,password,role,reset=args.action=='reset')
    print('账号已更新；原登录会话已失效')

if __name__=='__main__': main()
