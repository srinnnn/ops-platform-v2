import http.client
import json
import threading
import time
import unittest
from urllib.parse import quote
from unittest.mock import patch

from image_naming_ui import server
from test_product_catalog import CatalogTests


class CatalogApiTests(unittest.TestCase):
    def setUp(self):
        self.fixture = CatalogTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        root = self.fixture.root
        self.patches = patch.multiple(server, DATA=root, CATALOG_DB=self.fixture.database,
                                     CATALOG_DIR=root / 'imports', PRICE_DB=self.fixture.prices,
                                     LOG_DIR=root / 'logs', ACCESS_LOG=root / 'logs/access.log')
        self.patches.start()
        self.addCleanup(self.patches.stop)
        self.httpd = server.Workbench(('127.0.0.1', 0))
        self.httpd.active_database = self.fixture.index
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()

    def request(self, method, path, body=None, token=True):
        headers = {'X-Workbench-Token': self.httpd.token if token else 'invalid'}
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers['Content-Type'] = 'application/json'
        conn = http.client.HTTPConnection('127.0.0.1', self.httpd.server_port, timeout=15)
        try:
            conn.request(method, path, body, headers)
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    def test_upload_confirm_run_poll_and_persist(self):
        file = self.fixture.workbook([['安踏儿童', 'A1', '大表更新标题', '', 199, 99, '黑色']])
        status, result = self.request('PUT', '/api/catalog/file?name=' + quote('最新版.xlsx'), file.read_bytes())
        self.assertEqual(status, 200, result)
        version = result['version']['id']
        self.assertEqual(result['version']['summary']['new'], 1)
        status, result = self.request('POST', '/api/catalog/confirm', {'version_id': version})
        self.assertEqual(status, 200, result)
        status, result = self.request('POST', '/api/catalog/run', {'version_id': version, 'upload': False})
        self.assertEqual(status, 200, result)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            status, result = self.request('GET', '/api/catalog/status')
            if result['job']['state'] != 'running':
                break
            time.sleep(.05)
        self.assertEqual(result['job']['state'], 'complete', result)
        self.assertEqual(result['tasks'], [{'state': 'complete', 'count': 1}])
        self.assertEqual(self.fixture.image_rows()[0][1], '100')
        status, detail = self.request('GET', '/api/catalog/detail?version=' + version)
        self.assertEqual(status, 200, detail)
        self.assertEqual(detail['version']['state'], 'complete')

    def test_bad_file_and_unauthorized_mutations_are_rejected(self):
        status, result = self.request('PUT', '/api/catalog/file?name=bad.xlsx', b'not an excel file')
        self.assertEqual(status, 400, result)
        status, result = self.request('POST', '/api/catalog/confirm', {'version_id': 'missing'}, token=False)
        self.assertEqual(status, 403, result)
        self.assertEqual(server.product_catalog.status(self.fixture.database)['versions'], [])


if __name__ == '__main__':
    unittest.main()
