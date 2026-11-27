"""Core session and scoped permission checks for the P2 member workbench."""
import hmac
import json
import os
import re
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

SESSION = '__Host-ops-core-session'
CSRF = '__Host-ops-core-csrf'
PREFIX = '/api/core/v1'
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class CoreAccess:
    def __init__(self, origin, public_origin, brand_code, brand_id, application, read_action, post_action):
        self.origin = self.validate_origin(origin, internal=True)
        self.public_origin = self.validate_origin(public_origin)
        fields = (brand_code, brand_id, application, read_action)
        if not all(ID.fullmatch(value) for value in fields) or (post_action and not ID.fullmatch(post_action)):
            raise ValueError('Invalid P2 Core scope or action configuration')
        self.brand_code = brand_code
        self.brand_id = brand_id
        self.application = application
        self.read_action = read_action
        self.post_action = post_action
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    @classmethod
    def from_environment(cls):
        origin = os.environ.get('P2_CORE_ORIGIN')
        if not origin:
            return None
        return cls(origin, *(os.environ.get(name, '') for name in (
            'DAM_PUBLIC_ORIGIN', 'P2_CORE_BRAND_CODE', 'P2_CORE_BRAND_ID',
            'P2_CORE_APPLICATION_ID', 'P2_CORE_READ_ACTION', 'P2_CORE_POST_ACTION',
        )))

    @staticmethod
    def validate_origin(origin, *, internal=False):
        parsed = urlsplit(origin)
        loopback = parsed.hostname in {'127.0.0.1', '::1', 'localhost'}
        if (not parsed.hostname or parsed.username is not None or parsed.password is not None
                or parsed.path or parsed.query or parsed.fragment or re.search(r'[\s\\]', origin)
                or (parsed.scheme != 'https' and not (internal and loopback and parsed.scheme == 'http'))):
            raise ValueError('Invalid P2 Core origin')
        return origin

    def get(self, path, session):
        request = Request(self.origin + PREFIX + path, headers={'Cookie': f'{SESSION}={session}'})
        try:
            with self.opener.open(request, timeout=5) as response:
                raw = response.read(256 * 1024 + 1)
                if len(raw) > 256 * 1024:
                    return 503, {}
                body = json.loads(raw)
                if response.status == 200 and isinstance(body, dict):
                    return 200, body
        except HTTPError as error:
            with error:
                if error.code in {401, 403, 404}:
                    return error.code, {}
        except (URLError, OSError, ValueError):
            pass
        return 503, {}

    def handle(self, access, handler, path, brand, member_gets, member_posts):
        if brand != self.brand_code:
            access.json(handler, 404, {'error': 'RESOURCE_NOT_FOUND'})
            return True
        if path == '/login' and handler.command == 'GET':
            access.send(handler, 303, headers=[('Location', self.public_origin + PREFIX + '/auth/login')])
            return True

        cookies = access.cookies(handler)
        session = cookies.get(SESSION, '')
        if not re.fullmatch(r'[A-Za-z0-9_.~-]{1,256}', session):
            if handler.command == 'GET' and not path.startswith(('/api/', '/auth/', '/dam/')):
                access.send(handler, 303, headers=[('Location', self.public_origin + PREFIX + '/auth/login')])
            else:
                access.json(handler, 401, {'error': 'UNAUTHENTICATED'})
            return True

        action = self.action(handler, path, member_gets, member_posts, cookies)
        if not action:
            access.json(handler, 403, {'error': 'PERMISSION_DENIED'})
            return True

        status, identity = self.get('/me', session)
        if status == 200:
            params = urlencode({'brand_id': self.brand_id, 'module_id': 'P2', 'application_id': self.application})
            status, grants = self.get('/me/permissions?' + params, session)
        if status != 200:
            access.json(handler, status, {'error': {401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED',
                                                   404: 'RESOURCE_NOT_FOUND', 503: 'CORE_UNAVAILABLE'}[status]})
            return True

        employee = identity.get('employee_id')
        permissions = grants.get('permissions')
        if (not isinstance(employee, str) or not ID.fullmatch(employee)
                or grants.get('employee_id') != employee or grants.get('brand_id') != self.brand_id
                or not isinstance(permissions, list)):
            access.json(handler, 503, {'error': 'INVALID_CORE_RESPONSE'})
            return True
        if not any(isinstance(permission, dict) and permission.get('module_id') == 'P2'
                   and permission.get('application_id') == self.application and permission.get('action') == action
                   for permission in permissions):
            access.json(handler, 403, {'error': 'PERMISSION_DENIED'})
            return True

        handler.allowed_brands = frozenset({brand})
        handler.auth_user = {'username': employee, 'role': 'member'}
        if path == '/auth/me':
            access.json(handler, 200, {'enabled': True, **handler.auth_user, 'brand': brand,
                                       'portal_url': self.public_origin, 'shared_management': False,
                                       'auth_mode': 'core'})
            return True
        return False

    def action(self, handler, path, member_gets, member_posts, cookies):
        if handler.command == 'GET':
            query = parse_qs(urlsplit(handler.path).query)
            if (path.rstrip('/') == '/admin' or path.startswith('/admin/') or path == '/library-status.html'
                    or 'admin' in query.get('view', [])):
                return None
            if path == '/auth/me' or path in member_gets or not path.startswith(('/api/', '/auth/', '/dam/')):
                return self.read_action
        if handler.command == 'POST' and path in member_posts:
            csrf = handler.headers.get('X-CSRF-Token', '')
            cookie = cookies.get(CSRF, '')
            if (handler.headers.get('Origin') == self.public_origin and csrf and csrf.isascii()
                    and cookie.isascii() and hmac.compare_digest(csrf, cookie)):
                return self.post_action
        return None
