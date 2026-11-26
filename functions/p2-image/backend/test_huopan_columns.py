import http.client
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from openpyxl import Workbook
from image_naming_ui import server

class Fixture:
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.file=self.root/'board.xlsx'
        book=Workbook();sheet=book.active;sheet.title='棉羽'
        sheet.append(['说明','货号','货号'])
        sheet.append(['WRONG_A','SKU_B','WRONG_C'])
        sheet.append(['OTHER_A','SKU_B','OTHER_C'])
        sheet.append(['LAST_A','SKU_B2','LAST_C'])
        book.save(self.file);book.close()
        self.config=self.root/'huopan_config.json'
        self.patches=patch.multiple(server,HUOPAN_CONFIG_FILE=self.config,DATA=self.root,
                                   LOG_DIR=self.root,ACCESS_LOG=self.root/'access.log')
        self.patches.start();self.addCleanup(self.patches.stop)
        self.initial={'active_id':'one','boards':[{'id':'one','name':'测试货盘','file':str(self.file),
            'sheets':[{'sheet':'棉羽','label':'棉羽主题','kuan_col':'A'}]},
            {'id':'two','name':'另一货盘','file':str(self.file),'sheets':[{'sheet':'棉羽','label':'另一主题','kuan_col':'C'}]}]}
        server.save_huopan_config(self.initial)

class ColumnTests(Fixture,unittest.TestCase):
    def test_update_uses_selected_column_with_duplicate_headers(self):
        server.huopan_update_board({'board_id':'one','sheets':[{'sheet':'棉羽','label':'棉羽主题','kuan_col':'b'}]})
        theme=server.huopan_themes()['themes'][0]
        self.assertEqual(theme['models'],['SKU_B','SKU_B2'])
        self.assertEqual(theme['kuan_col'],'B')
        saved=server.load_huopan_config()
        self.assertEqual(saved['active_id'],'one')
        self.assertEqual(saved['boards'][1],self.initial['boards'][1])
        self.assertEqual(server.huopan_inspect_board('one')['board']['sheets'][0]['kuan_col'],'B')

    def test_invalid_and_missing_column_cannot_save(self):
        before=self.config.read_bytes()
        for col in ['',None,'B1','XFE','D']:
            with self.subTest(col=col),self.assertRaises(ValueError):
                server.huopan_update_board({'board_id':'one','sheets':[{'sheet':'棉羽','kuan_col':col}]})
            self.assertEqual(self.config.read_bytes(),before)

    def test_bad_saved_column_never_falls_back_to_a(self):
        for col in ['', 'B1','D']:
            bad=json.loads(json.dumps(self.initial));bad['boards'][0]['sheets'][0]['kuan_col']=col
            server.save_huopan_config(bad)
            theme=server.huopan_themes()['themes'][0]
            self.assertEqual(theme['models'],[])
            self.assertIn('error',theme)

    def test_missing_duplicate_sheet_and_bad_header_rejected(self):
        for sheets in [[],[{'sheet':'missing','kuan_col':'B'}],
                       [{'sheet':'棉羽','kuan_col':'B'}]*2,
                       [{'sheet':'棉羽','kuan_col':'B','header_row':0}],
                       [{'sheet':'棉羽','kuan_col':'B','header_row':5}]]:
            with self.assertRaises(ValueError):server.huopan_update_board({'board_id':'one','sheets':sheets})

    def test_header_row_is_explicit_and_skipped(self):
        server.huopan_update_board({'board_id':'one','sheets':[{'sheet':'棉羽','kuan_col':'B','header_row':3}]})
        self.assertEqual(server.huopan_themes()['themes'][0]['models'],['SKU_B2'])
        self.assertEqual(server.huopan_themes()['themes'][0]['header_row'],3)

    def test_preview_identifies_duplicate_headers_by_column_letter(self):
        sheet=server.huopan_inspect_workbook(str(self.file))['sheets'][0]
        self.assertEqual(sheet['columns'],['A','B','C'])
        self.assertEqual(sheet['preview'][0],['说明','货号','货号'])

    def test_corrupt_config_is_not_overwritten_with_defaults(self):
        self.config.write_text('{bad',encoding='utf-8')
        with self.assertRaises(ValueError): server.load_huopan_config()
        self.assertEqual(self.config.read_text(),'{bad')

    def test_save_failure_preserves_previous_config(self):
        before=self.config.read_bytes()
        with patch.object(server.os,'replace',side_effect=OSError('test')),self.assertRaises(OSError):
            server.huopan_update_board({'board_id':'one','sheets':[{'sheet':'棉羽','kuan_col':'B'}]})
        self.assertEqual(self.config.read_bytes(),before)

class ApiTests(Fixture,unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.httpd=server.Workbench(('127.0.0.1',0))
        self.thread=threading.Thread(target=self.httpd.serve_forever,daemon=True);self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.httpd.shutdown();self.httpd.server_close();self.thread.join()

    def request(self,path,payload,token=True):
        conn=http.client.HTTPConnection('127.0.0.1',self.httpd.server_port,timeout=10)
        try:
            conn.request('POST',path,json.dumps(payload),{'Content-Type':'application/json',
                'X-Workbench-Token':self.httpd.token if token else 'invalid'})
            response=conn.getresponse();return response.status,json.loads(response.read())
        finally:conn.close()

    def test_inspect_update_and_invalid_auth(self):
        self.assertEqual(self.request('/api/huopan/boards/inspect',{'board_id':'one'})[0],200)
        payload={'board_id':'one','sheets':[{'sheet':'棉羽','kuan_col':'B'}]}
        self.assertEqual(self.request('/api/huopan/boards/update',payload,False)[0],403)
        status,result=self.request('/api/huopan/boards/update',payload)
        self.assertEqual(status,200,result)
        self.assertEqual(server.huopan_themes()['themes'][0]['models'],['SKU_B','SKU_B2'])
        self.assertEqual(self.request('/api/huopan/boards/update',{'board_id':'missing','sheets':payload['sheets']})[0],400)

    def test_new_import_requires_explicit_column(self):
        payload={'name':'new','file':str(self.file),'sheets':[{'sheet':'棉羽','kuan_col':''}]}
        self.assertEqual(self.request('/api/huopan/boards/add',payload)[0],400)
        payload['sheets'][0]['kuan_col']='C'
        self.assertEqual(self.request('/api/huopan/boards/add',payload)[0],200)
        self.assertEqual(server.huopan_themes()['themes'][0]['models'],['WRONG_C','OTHER_C','LAST_C'])

if __name__=='__main__':unittest.main()
