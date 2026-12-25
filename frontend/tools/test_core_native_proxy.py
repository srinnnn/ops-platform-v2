"""Exercise the common proxy with an existing native Nginx and local fixtures."""
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

NGINX = os.environ.get('NGINX_BIN') or shutil.which('nginx')
DEPLOY = Path(__file__).resolve().parents[1] / 'deploy'


class PublicImageContract(unittest.TestCase):
    def test_smoke_commands_have_checked_in_sources(self):
        root = DEPLOY.parent
        commands = (root / 'tools/bee-build-base-image.sh').read_text(encoding='utf-8')
        checks = set(re.findall(r'python3 (?:-I -B )?(tools/[\w.-]+\.py)', commands))
        self.assertTrue({'tools/test-core-original-size.py', 'tools/test-core-nginx.py',
                         'tools/test-base-nginx.py', 'tools/bee-build-assets.py'} <= checks)
        for check in checks:
            with self.subTest(script=check):
                self.assertTrue((root / check).is_file())
                compile((root / check).read_bytes(), check, 'exec')

    def test_base_has_no_side_routes_or_business_overrides(self):
        base = (DEPLOY / 'core-base.location').read_text(encoding='utf-8')
        entry = (DEPLOY / 'ops-portal-base').read_text(encoding='utf-8')
        self.assertEqual(re.findall(r'^\s*proxy_pass (.*);', base, re.MULTILINE),
                         ['$core_origin$request_uri'])
        self.assertNotIn('include ', base)
        self.assertEqual(set(re.findall(r'\b[A-Z0-9_]+_SIT_SERVICE\b', entry)), {'CORE_SIT_SERVICE'})
        for module in range(1, 5):
            self.assertRegex(base, rf'location \^~ /api/p{module}/ \{{[^}}]*return 503;')
        self.assertIn('proxy_next_upstream off;', base)
        self.assertIn('proxy_request_buffering off;', base)

    def test_update_metadata_cannot_fall_back_to_the_web_application(self):
        nginx = (DEPLOY / 'nginx.conf').read_text(encoding='utf-8')
        self.assertRegex(nginx, r'location = /review-extension\.json \{[^}]*try_files \$uri =404;[^}]*no-store')
        self.assertRegex(nginx, r'location \^~ /assets/employee-client/ \{[^}]*return 404;')
        for name in ('Dockerfile', 'Dockerfile.base'):
            dockerfile = (DEPLOY.parent / name).read_text(encoding='utf-8')
            self.assertIn('test -s /opt/portal/review-extension.json', dockerfile)
            self.assertIn('test "$#" = 1', dockerfile)
            self.assertIn('sha256sum "$1"', dockerfile)


@unittest.skipUnless(NGINX, 'existing native Nginx required')
class CoreProxy(unittest.TestCase):
    def test_exact_routes_and_forbidden_methods(self):
        received = []
        class Upstream(BaseHTTPRequestHandler):
            def answer(self):
                self.rfile.read(int(self.headers.get('Content-Length', '0')))
                received.append((self.command, self.path))
                body = json.dumps(dict(method=self.command, path=self.path, host=self.headers['Host'],
                    csrf=self.headers.get('X-CSRF-Token'), key=self.headers.get('Idempotency-Key'))).encode()
                self.send_response(200)
                self.send_header('Cache-Control', 'public, max-age=300')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers(); self.wfile.write(body)
            do_GET = do_POST = do_PUT = answer
            def log_message(self, *args): pass
        with ExitStack() as cleanup:
            server = cleanup.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), Upstream))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            cleanup.callback(server.shutdown)
            with socket.socket() as reservation:
                reservation.bind(('127.0.0.1', 0)); port = reservation.getsockname()[1]
            with tempfile.TemporaryDirectory(prefix='core-proxy-') as folder:
                root = Path(folder); (root / 'logs').mkdir(); (root / 'temp').mkdir()
                routes = (DEPLOY / 'core-base.location').read_text(encoding='utf-8')
                config = root / 'nginx.conf'
                config.write_text('worker_processes 1; events {} http { access_log off; server { '
                    f'listen 127.0.0.1:{port}; '
                    f'set $core_origin http://127.0.0.1:{server.server_port}; '
                    'set $portal_server_name portal.fixture.invalid; ' + routes + ' } }', encoding='utf-8')
                args = [NGINX, '-p', root.as_posix() + '/', '-c', 'nginx.conf']
                proc = subprocess.Popen([*args, '-g', 'daemon off;'], cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                try:
                    for _ in range(100):
                        if proc.poll() is not None: self.fail(proc.stderr.read().decode(errors='replace'))
                        try:
                            with socket.create_connection(('127.0.0.1', port), .1): break
                        except OSError: time.sleep(.02)
                    def request(method, path):
                        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
                        try:
                            connection.request(method, path, '{}', {'X-CSRF-Token': 'synthetic-csrf', 'Idempotency-Key': 'synthetic-key'})
                            response = connection.getresponse()
                            if path.split('?')[0] == '/api/p4/v1/tasks/task-fixture/stop-credential':
                                self.assertEqual(response.getheader('Cache-Control'), 'no-store')
                            return response.status, response.read()
                        finally: connection.close()
                    for method, path in [('GET', 'me'), ('GET', 'me/device-bindings'),
                                         ('POST', 'me/device-bindings/approvals'), ('POST', 'files')]:
                        url = '/api/core/v1/' + path + '?probe=fixture'
                        with self.subTest(method=method, path=path):
                            status, raw = request(method, url)
                            self.assertEqual(status, 200)
                            self.assertEqual(json.loads(raw), dict(method=method, path=url,
                                host='portal.fixture.invalid', csrf='synthetic-csrf', key='synthetic-key'))
                    self.assertEqual(len(received), 4)
                    paths = ['tasks', 'pilot-shops', 'fixture/task-preparations', 'fixture/workbook-inspections',
                             'fixture/workbook-filter-values', 'fixture/workbook-previews', 'fixture/workbook-preparations',
                             'fixture/workbook-preparations/task-fixture/freeze', 'fixture/workbook-preparations/task.fixture/freeze',
                             'fixture/workbook-preparations/task-fixture/freeze/extra', 'fixture/execute',
                             'tasks/task.fixture/stop-credential', 'tasks/task-fixture/stop-credential/extra',
                             'fixture/tasks/task-fixture/stop-credential']
                    paths += ['tasks/task-fixture' + suffix for suffix in ('', '/input', '/input/content',
                        '/input/prepared', '/original', '/archive/output', '/dispatch', '/schedule', '/progress',
                        '/results', '/stop-proof', '/stop-credential')]
                    paths += ['fixture/pdf-' + op + '?brand_id=fixture&shop_id=demo'
                              for op in ('inspection', 'confirmation')]
                    paths += ['fixture/tasks/' + 'a'*32 + '/' + op for op in
                              ('input', 'collector-result', 'pdf-sources/' + 'b'*64 + '/pages/2',
                               'device-plan', 'device-captures', 'resume', 'captures', 'capture-plan', 'input/extra')]
                    paths += [kind + '?brand_id=fixture&application_id=demo&cursor=0'
                              for kind in ('tasks', 'pilot-shops')]
                    for path in paths:
                        for method in ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'):
                            with self.subTest(method=method, path=path):
                                self.assertEqual(request(method, '/api/p4/v1/' + path)[0], 503)
                    self.assertEqual(len(received), 4)
                finally:
                    subprocess.run([*args, '-s', 'quit'], cwd=root, capture_output=True, timeout=5)
                    proc.wait(timeout=10)
                    proc.stderr.close()


if __name__ == '__main__': unittest.main()
