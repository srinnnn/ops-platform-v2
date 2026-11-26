import concurrent.futures
import http.client
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import dam_folder_settings as settings
from image_naming_ui import server

class FolderFixture:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root/'config.json'
        self.original = {'host':'https://example.invalid','key_id':'private-key',
                         'secret':'private-secret','allowed_folder_ids':[6656],
                         'allowed_parent_ids':[9],'write_enabled':False,'extra':{'a':1}}
        self.path.write_text(json.dumps(self.original),encoding='utf-8')
        self.module = SimpleNamespace(CONFIG_PATH=self.path,load_config=self.read)

    def read(self):
        return json.loads(self.path.read_text(encoding='utf-8'))

class FolderSettingsTests(FolderFixture, unittest.TestCase):
    def test_add_persists_without_changing_credentials_or_write_permissions(self):
        response = settings.add(self.module,'12345')
        expected = dict(self.original,allowed_folder_ids=[6656,12345])
        self.assertEqual(self.read(),expected)
        self.assertTrue(response['added'])
        self.assertEqual(set(response),{'folder_ids','folder_id','added'})
        fresh = SimpleNamespace(CONFIG_PATH=self.path,load_config=self.read)
        self.assertEqual(settings.status(fresh),{'folder_ids':[6656,12345]})

    def test_duplicate_does_not_rewrite_file(self):
        before=self.path.read_bytes()
        self.assertFalse(settings.add(self.module,6656)['added'])
        self.assertEqual(self.path.read_bytes(),before)

    def test_invalid_ids_leave_config_unchanged(self):
        before=self.path.read_bytes()
        for value in [None,True,0,-1,1.5,'1.0','1e3','-2','abc',[],{},9007199254740992]:
            with self.subTest(value=value),self.assertRaises(ValueError):
                settings.add(self.module,value)
        self.assertEqual(self.path.read_bytes(),before)

    def test_atomic_write_failure_preserves_config_and_cleans_temp(self):
        before=self.path.read_bytes()
        with patch.object(settings.os,'replace',side_effect=OSError('failure')),self.assertRaises(ValueError):
            settings.add(self.module,12345)
        self.assertEqual(self.path.read_bytes(),before)
        self.assertEqual(list(self.root.glob('.dam-pools-*')),[])

    def test_concurrent_additions_are_not_lost(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
            list(executor.map(lambda n:settings.add(self.module,n),range(100,110)))
        self.assertEqual(set(self.read()['allowed_folder_ids']),{6656,*range(100,110)})

class FolderApiTests(FolderFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.patches=patch.multiple(server,dam_control=self.module,DATA=self.root,
                                   LOG_DIR=self.root,ACCESS_LOG=self.root/'access.log')
        self.patches.start()
        self.addCleanup(self.patches.stop)
        self.httpd=server.Workbench(('127.0.0.1',0))
        self.thread=threading.Thread(target=self.httpd.serve_forever,daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()

    def request(self,method,path,payload=None,authorized=True):
        conn=http.client.HTTPConnection('127.0.0.1',self.httpd.server_port,timeout=10)
        headers={'Content-Type':'application/json','X-Workbench-Token':self.httpd.token if authorized else 'invalid'}
        try:
            conn.request(method,path,json.dumps(payload) if payload is not None else None,headers)
            response=conn.getresponse()
            return response.status,json.loads(response.read())
        finally:
            conn.close()

    def test_api_add_and_get(self):
        code,result=self.request('POST','/api/dam/folders/add',{'folder_id':'12345'})
        self.assertEqual(code,200,result)
        self.assertEqual(self.request('GET','/api/dam/folders'),(200,{'folder_ids':[6656,12345]}))
        self.assertNotIn('private-',json.dumps(result))

    def test_api_rejects_invalid_and_unauthorized(self):
        for payload,authorized,expected in [({'folder_id':False},True,400),({'folder_id':12345},False,403)]:
            code,result=self.request('POST','/api/dam/folders/add',payload,authorized)
            self.assertEqual(code,expected,result)
        self.assertEqual(self.read(),self.original)

if __name__=='__main__':
    unittest.main()
