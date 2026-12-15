"""Exercise the approved AF/HCO proxy with an existing native Nginx and local fixtures."""
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

NGINX = os.environ.get('NGINX_BIN') or shutil.which('nginx')
DEPLOY = Path(__file__).resolve().parents[1] / 'deploy'


@unittest.skipUnless(NGINX, 'existing native Nginx required')
class AfHcoProxy(unittest.TestCase):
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
            with tempfile.TemporaryDirectory(prefix='af-hco-proxy-') as folder:
                root = Path(folder); (root / 'logs').mkdir(); (root / 'temp').mkdir()
                proxy = root / 'af-hco-proxy.location'
                proxy.write_text((DEPLOY / proxy.name).read_text(), encoding='utf-8')
                routes = (DEPLOY / 'core-base.location').read_text().replace(
                    '/etc/nginx/af-hco-proxy.location', proxy.as_posix())
                config = root / 'nginx.conf'
                config.write_text('worker_processes 1; events {} http { access_log off; server { '
                    f'listen 127.0.0.1:{port}; set $af_hco_origin http://127.0.0.1:{server.server_port}; '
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
                    prefix = '/api/p4/v1/'
                    routes = [('POST', 'tasks'), ('GET', 'anf/task-preparations')]
                    routes += [('POST', 'anf/' + value) for value in ('workbook-inspections', 'workbook-filter-values', 'workbook-previews')]
                    routes += [(method, 'anf/workbook-preparations') for method in ('GET', 'POST')]
                    routes += [('POST', 'anf/workbook-preparations/task-fixture/freeze')]
                    routes += [('GET', 'tasks/task-fixture' + value) for value in ('', '/input', '/input/content', '/input/prepared')]
                    routes += [('PUT', 'tasks/task-fixture/' + value) for value in ('original', 'archive/output')]
                    routes += [('POST', 'tasks/task-fixture/' + value) for value in ('dispatch', 'schedule', 'progress', 'results', 'stop-proof', 'stop-credential')]
                    for method, path in routes:
                        with self.subTest(method=method, path=path):
                            status, raw = request(method, prefix + path + '?probe=fixture')
                            self.assertEqual(status, 200); body = json.loads(raw)
                            self.assertEqual(body, dict(method=method, path=prefix + path + '?probe=fixture',
                                host='portal.fixture.invalid', csrf='synthetic-csrf', key='synthetic-key'))
                    self.assertEqual(len(received), 20)
                    rid = 'a' * 32
                    ritual = 'rituals/tasks/' + rid + '/'
                    scope = 'brand_id=6fda585d42e1e842fcdc26a34888c3be&shop_id=sit-rituals-review'
                    for op in ('inspection', 'confirmation'):
                        url = prefix + 'rituals/pdf-' + op + '?' + scope
                        self.assertEqual(request('POST',url)[0], 200)
                        self.assertEqual(request('GET',url)[0], 405)
                        self.assertEqual(request('POST',url.replace('sit-rituals-review','other'))[0], 503)
                    for method, operations in [('GET',['input','collector-result','pdf-sources/'+'b'*64+'/pages/2']),
                                               ('POST',['device-plan','device-captures','resume'])]:
                        for op in operations:
                            self.assertEqual(request(method,prefix+ritual+op)[0],200)
                            self.assertEqual(request('PUT',prefix+ritual+op)[0],405)
                    for op in ('captures','capture-plan','input/extra'):
                        self.assertEqual(request('POST',prefix+ritual+op)[0],503)
                    self.assertEqual(request('GET',prefix+'tasks?brand_id=6fda585d42e1e842fcdc26a34888c3be&application_id=rituals-price-audit&cursor=0')[0],200)
                    for brand, application in (
                        ('6fda585d42e1e842fcdc26a34888c3be', 'rituals-price-audit'),
                        ('b3fcfcc319ba669fae2a92780cc62601', 'p4-bape-price-verification'),
                        ('842552234f8c9496f6c55ba2359ae221', 'p4-rapido-review'),
                        ('44fb5b8cf9f4700a8ca57bd06605377e', 'p4-columbia-review'),
                    ):
                        for path in ('tasks', 'pilot-shops'):
                            query = '?brand_id=' + brand + '&application_id=' + application
                            with self.subTest(enrolled=application, path=path):
                                self.assertEqual(request('GET', prefix + path + query)[0], 200)
                    self.assertEqual(len(received), 37)
                    for method in ('GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'):
                        with self.subTest(forbidden=method):
                            self.assertEqual(request(method, prefix + 'tasks/task-fixture/stop-credential')[0], 405)
                    for brand in ('bape', 'rapido', 'columbia'):
                        with self.subTest(forbidden=brand):
                            self.assertEqual(request('POST', prefix + brand + '/tasks/task-fixture/stop-credential')[0], 503)
                    for method, path in [('POST', 'tasks/task.fixture/stop-credential'),
                            ('POST', 'tasks/task-fixture/stop-credential/extra'),
                            ('DELETE', 'anf/workbook-preparations'), ('GET', 'anf/workbook-preparations/task-fixture/freeze'),
                            ('POST', 'tasks/task-fixture/input/prepared'), ('POST', 'anf/workbook-preparations/task.fixture/freeze'),
                            ('POST', 'anf/workbook-preparations/task-fixture/freeze/extra'), ('POST', 'bape/execute'),
                            ('GET', 'tasks?brand_id=unregistered&application_id=p4-bape-price-verification'),
                            ('GET', 'pilot-shops?brand_id=unregistered&application_id=p4-bape-price-verification')]:
                        with self.subTest(method=method, path=path):
                            self.assertIn(request(method, prefix + path)[0], (400, 403, 404, 405, 503))
                    self.assertEqual(len(received), 37)
                finally:
                    subprocess.run([*args, '-s', 'quit'], cwd=root, capture_output=True, timeout=5)
                    proc.wait(timeout=10)
                    proc.stderr.close()


if __name__ == '__main__': unittest.main()
