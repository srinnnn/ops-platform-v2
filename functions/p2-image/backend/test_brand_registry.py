from contextlib import closing
import http.client
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
import uuid
from unittest.mock import Mock, patch

from openpyxl import Workbook
import brand_registry as brands
import product_catalog
from dam_vector_store import initialize_db

class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.registry=brands.Registry(self.root)
        self.registry.add('示例甲','DEMO',['示例甲子系列'])
        with patch('dam_folder_settings.add', return_value={'added':True}):
            self.registry.add_pool('DEMO',7156,SimpleNamespace())

    def test_register_persist_and_no_data_copy(self):
        (self.root/'sentinel.txt').write_text('DEMO')
        self.registry.add('示例乙','river',['示例乙儿童'])
        new=brands.Registry(self.root)
        self.assertEqual(new.get('RIVER')['aliases'],['示例乙儿童'])
        self.assertEqual(list(new.data_dir('RIVER').iterdir()),[])
        self.assertEqual(new.data_dir('DEMO'),self.root/'brands'/'DEMO'/'data')
        self.assertEqual(list(new.data_dir('DEMO').iterdir()),[])

    def test_empty_registry_never_adopts_shared_files_or_pools(self):
        directory = self.root/'unassigned'
        directory.mkdir()
        (directory/'products.xlsx').write_bytes(b'untouched')
        empty = brands.Registry(directory)
        self.assertEqual(empty.list(), [])
        with self.assertRaisesRegex(ValueError, '登记'):
            empty.require_active()
        empty.add('示例丙','OTHER')
        empty.require_active()
        self.assertEqual(empty.get('OTHER')['folder_ids'], [])
        self.assertEqual(list(empty.data_dir('OTHER').iterdir()), [])
        with self.assertRaises(ValueError):
            empty.set_lifecycle('OTHER','disable')
        self.assertEqual((directory/'products.xlsx').read_bytes(), b'untouched')

    def test_registered_pool_and_unowned_directory_cannot_be_reassigned(self):
        other=self.root/'brands'/'OTHER'/'data'
        other.mkdir(parents=True)
        (other/'kept.txt').write_text('do not adopt')
        with self.assertRaises(ValueError):
            self.registry.add('示例丙','OTHER')
        self.assertEqual((other/'kept.txt').read_text(),'do not adopt')
        self.registry.add('示例乙','RIVER')
        records=self.registry.list()
        records[-1]['folder_ids']=[7156]
        self.registry.path.write_text(json.dumps({'version':1,'brands':records}),encoding='utf-8')
        with self.assertRaisesRegex(ValueError,'图池'):
            self.registry.require_active()

    def test_invalid_duplicate_names_and_paths_rejected(self):
        for code in ['../DEMO','X','A_B','A'*17]:
            with self.assertRaises(ValueError): self.registry.add('test',code)
        with self.assertRaises(ValueError): self.registry.add('示例甲','OTHER')
        with self.assertRaises(ValueError): self.registry.add('Other','DEMO')
        self.registry.add('示例乙','RIVER')
        with self.assertRaises(ValueError): self.registry.update_aliases('RIVER',['示例甲子系列'])
        with self.assertRaises(ValueError): self.registry.get('UNKNOWN')

    def test_scoped_pools_and_foreign_pool_rejected(self):
        self.registry.add('示例乙','RIVER')
        config_path=self.root/'test-pools.json'
        config_path.write_text(json.dumps({'allowed_folder_ids':[7156,8000]}))
        module=SimpleNamespace(CONFIG_PATH=config_path,load_config=lambda:json.loads(config_path.read_text()))
        scoped=brands.ScopedDam(module,self.registry,'RIVER')
        self.assertEqual(scoped.load_config()['allowed_folder_ids'],[])
        with self.assertRaises(ValueError): self.registry.add_pool('RIVER',7156,module)
        with self.assertRaisesRegex(ValueError,'归属'):
            self.registry.add_pool('RIVER',8000,module)
        self.assertEqual(self.registry.get('RIVER')['folder_ids'],[])
        self.assertEqual(scoped.load_config()['allowed_folder_ids'],[])
        self.assertTrue(self.registry.add_pool('RIVER',8001,module)['added'])
        self.assertFalse(self.registry.add_pool('RIVER',8001,module)['added'])
        self.assertEqual(scoped.load_config()['allowed_folder_ids'],[8001])
        self.assertEqual(module.load_config()['allowed_folder_ids'],[7156,8000,8001])
        self.assertEqual(self.registry.get('DEMO')['folder_ids'],[7156])

    def workbook(self,brand,sku='A001'):
        p=self.root/(uuid.uuid4().hex+'.xlsx')
        w=Workbook();w.active.append(['品牌','货号','标题','实际售价'])
        w.active.append([brand,sku,'商品',99]);w.save(p);w.close()
        return p

    def test_snapshot_brand_validation_and_code_mapping(self):
        self.registry.add('示例乙','RIVER',['示例乙儿童'])
        row=product_catalog.read_snapshot(self.workbook('示例乙儿童'),self.registry.get('RIVER'))[0]
        self.assertEqual(next(iter(row.values()))['brand_code'],'RIVER')
        with self.assertRaises(ValueError): product_catalog.read_snapshot(self.workbook('示例甲'),self.registry.get('RIVER'))

    def test_brand_alias_change_keeps_same_product(self):
        self.registry.add('示例乙','RIVER',['示例乙儿童'])
        database=self.registry.data_dir('RIVER')/'product_catalog.sqlite'
        first=product_catalog.preview(database,self.workbook('示例乙'),'first',brand=self.registry.get('RIVER'))
        product_catalog.confirm(database,first['version']['id'])
        second=product_catalog.preview(database,self.workbook('示例乙儿童'),'second',brand=self.registry.get('RIVER'))
        self.assertEqual(second['version']['summary']['unchanged'],1)
        self.assertEqual(second['version']['summary']['missing'],0)

class GatewayTests(RegistryTests):
    def setUp(self):
        super().setUp()
        self.source=Path(__file__).parent/'image_naming_ui/server.py'
        self.enterContext(patch.object(sys, "path", [str(self.source.parent), *sys.path]))
        spec=importlib.util.spec_from_file_location('_brand_test_'+uuid.uuid4().hex,self.source)
        self.module=importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        self.httpd=self.module.Workbench(('127.0.0.1',0),registry=self.registry)
        self.thread=threading.Thread(target=self.httpd.serve_forever,daemon=True);self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.httpd.shutdown();self.httpd.gateway.close();self.httpd.server_close();self.thread.join()
        import gc
        gc.collect()

    def request(self,method,path,body=None,brand='DEMO',token=None,referer=False):
        headers={}
        if referer: headers['Referer']=f'http://127.0.0.1:{self.httpd.server_port}/?brand={brand}'
        else: headers['X-Brand-Code']=brand
        if token: headers['X-Workbench-Token']=token
        if isinstance(body,dict): body=json.dumps(body).encode();headers['Content-Type']='application/json'
        conn=http.client.HTTPConnection('127.0.0.1',self.httpd.server_port,timeout=20)
        try:
            conn.request(method,path,body,headers);r=conn.getresponse();data=r.read()
            return r.status,json.loads(data)
        finally:conn.close()

    def register(self):
        token=self.request('GET','/api/brands')[1]['token']
        status,result=self.request('POST','/api/brands/add',{'code':'RIVER','name':'示例乙'},token=token)
        self.assertEqual(status,200,result)

    def test_empty_brand_isolation_and_referer_routing(self):
        self.register()
        (self.root/'huopan_config.json').write_text('{"boards":[{"id":"private"}]}')
        (self.root/'active_vector_db.txt').write_text('old-index.sqlite')
        first=self.request('GET','/api/config')[1]
        self.assertEqual(Path(first['data_dir']), self.registry.data_dir('DEMO'))
        self.assertFalse(first['has_input'])
        self.assertEqual(self.request('GET','/api/huopan/boards')[1]['boards'],[])
        self.assertEqual(self.request('GET','/api/vector/status')[1]['databases'],[])
        self.assertEqual((self.root/'active_vector_db.txt').read_text(),'old-index.sqlite')
        self.assertFalse(hasattr(self.httpd.gateway.runtime('DEMO'), 'socket'))
        other=self.request('GET','/api/config',brand='RIVER')[1]
        self.assertNotEqual(first['data_dir'],other['data_dir'])
        self.assertNotEqual(first['token'],other['token'])
        self.assertFalse(other['has_input'])
        self.assertEqual(self.request('GET','/api/vector/status',brand='RIVER')[1]['databases'],[])
        self.assertEqual(self.request('GET','/api/huopan/boards',brand='RIVER')[1]['boards'],[])
        self.assertEqual(self.request('GET','/api/config',brand='RIVER',referer=True)[1]['brand']['code'],'RIVER')
        self.assertEqual(self.request('GET','/api/config',brand='UNKNOWN')[0],400)
        self.assertEqual(self.request('POST','/api/vector/select',{'database':'other.sqlite'},brand='RIVER',token=first['token'])[0],403)

    def test_independent_full_snapshots_and_prices(self):
        self.register()
        for code,name,sku in [('DEMO','示例甲','A001'),('RIVER','示例乙','A001')]:
            config=self.request('GET','/api/config',brand=code)[1]
            status,result=self.request('PUT','/api/catalog/file?name=latest.xlsx',self.workbook(name,sku).read_bytes(),code,config['token'])
            self.assertEqual(status,200,result)
            version=result['version']['id']
            self.assertEqual(self.request('POST','/api/catalog/confirm',{'version_id':version},code,config['token'])[0],200)
        primary_db=self.registry.data_dir('DEMO')/'product_catalog.sqlite'
        before=primary_db.read_bytes()
        config=self.request('GET','/api/config',brand='RIVER')[1]
        status,result=self.request('PUT','/api/catalog/file?name=next.xlsx',self.workbook('示例乙','B001').read_bytes(),'RIVER',config['token'])
        self.assertEqual(status,200,result)
        self.assertEqual(result['version']['summary']['missing'],1)
        self.assertEqual(primary_db.read_bytes(),before)
        status,result=self.request('PUT','/api/catalog/file?name=wrong.xlsx',self.workbook('示例甲').read_bytes(),'RIVER',config['token'])
        self.assertEqual(status,400,result)
        file=self.workbook('示例乙')
        foreign=self.registry.data_dir('DEMO')/'source.xlsx'
        foreign.write_bytes(file.read_bytes())
        for forbidden in (file, foreign):
            status,result=self.request('POST','/api/price/import',{'path':str(forbidden)},'RIVER',config['token'])
            self.assertEqual(status,400,result)
        self.assertEqual(self.request('GET','/api/price/status',brand='RIVER')[1]['priced'],0)
        file=file.rename(self.registry.data_dir('RIVER')/'source.xlsx')
        status,result=self.request('POST','/api/price/import',{'path':str(file)},'RIVER',config['token'])
        self.assertEqual(status,200,result)
        self.assertEqual(self.request('GET','/api/price/status',brand='DEMO')[1]['priced'],0)
        self.assertEqual(self.request('GET','/api/price/status',brand='RIVER')[1]['priced'],1)

    def upload_fixture(self):
        self.register()
        token=self.request('GET','/api/config')[1]['token']
        worker,module_name=self.httpd.gateway.workers['DEMO']
        module=sys.modules[module_name]
        client=Mock()
        client.upload_files_batch.return_value=[{'status':'uploaded','asset':{'id':1}}]
        control=SimpleNamespace(load_config=lambda:{'allowed_folder_ids':[7156]},
            DamClient=lambda _:client, DamError=RuntimeError, ControlHandler=Mock())
        self.enterContext(patch.object(module,'dam_control',control))
        own=self.registry.data_dir('DEMO')/'first.jpg'
        other=self.registry.data_dir('RIVER')/'other.jpg'
        old=self.root/'old.jpg'
        for path in (own,other,old):
            path.write_bytes(b'synthetic')
        return worker,token,client,own,other,old

    def test_batch_checks_every_source_before_upload(self):
        worker,token,client,own,other,old=self.upload_fixture()
        def send(paths):
            body={'folderId':7156,'confirmation':'UPLOAD','files':[{'path':str(p)} for p in paths]}
            return self.request('POST','/dam/api/upload/batch',body,token=token)
        for forbidden in (old,other):
            self.assertEqual(send([own,forbidden])[0],400)
            client.upload_files_batch.assert_not_called()
        self.assertEqual(send([own])[0],200)
        client.upload_files_batch.assert_called_once_with(7156,[(own,own.name)],batch_size=10)

    def test_index_upload_rejects_foreign_directory_and_file(self):
        worker,token,client,own,other,old=self.upload_fixture()
        worker.active_database=own.parent/'images_upload.sqlite'
        self.enterContext(patch.dict(sys.modules, {'alibabacloud_oss_v2': SimpleNamespace()}))
        client._upload_sub_batch.side_effect=ValueError('不应开始上传')
        with closing(sqlite3.connect(worker.active_database)) as db, db:
            initialize_db(db)
            db.executemany("INSERT INTO config VALUES (?,?)",
                           [('schema_version','2'),('metric','cosine_normalized')])
        for folder,filename in [(other.parent,other.name),(own.parent,str(other)),
                                (old.parent,old.name),(own.parent,'../../RIVER/data/other.jpg')]:
            with closing(sqlite3.connect(worker.active_database)) as db, db:
                db.execute("INSERT OR REPLACE INTO config VALUES ('image_dir_at_build',?)",(str(folder),))
                db.execute("DELETE FROM images")
                db.execute("INSERT INTO images VALUES (?,?,?,?,?)",(filename,'','hash','{}',b'data'))
            status,result=self.request('POST','/api/dam/push',{'folder_id':7156},token=token)
            self.assertEqual(status,400,result)
            self.assertIn('当前品牌',result['error'])
            client._upload_sub_batch.assert_not_called()

    def test_catalog_rejects_cross_project_local_image_before_processing(self):
        worker,token,client,own,other,old=self.upload_fixture()
        book=Workbook()
        book.active.append(['品牌','货号','标题','商品主图'])
        book.active.append(['DEMO','A001','本地图片',str(other)])
        source=own.parent/'item.xlsx'
        book.save(source)
        book.close()
        status,result=self.request('PUT','/api/catalog/file?name=new.xlsx',source.read_bytes(),token=token)
        self.assertEqual(status,200,result)
        data={'version_id':result['version']['id']}
        self.assertEqual(self.request('POST','/api/catalog/confirm',data,token=token)[0],200)
        status,result=self.request('POST','/api/catalog/run',dict(data,upload=True,folder_id=7156),token=token)
        self.assertEqual(status,400,result)
        self.assertEqual(worker.catalog_job['state'],'idle')
        client.upload_file.assert_not_called()

    def test_registry_mutation_needs_management_token(self):
        status,result=self.request('POST','/api/brands/add',{'code':'RIVER','name':'示例乙'},token='invalid')
        self.assertEqual(status,403,result)
        self.assertEqual(len(self.registry.list()),1)

    def test_vector_and_dam_id_routes_use_only_selected_brand(self):
        self.register()
        for code,dam_id in [('DEMO','100'),('RIVER','200')]:
            folder=self.registry.data_dir(code)/'vector_indexes'
            folder.mkdir(parents=True,exist_ok=True)
            with sqlite3.connect(folder/'images_test.sqlite') as connection:
                initialize_db(connection)
                connection.executemany('INSERT INTO config VALUES (?,?)',[
                    ('schema_version','2'),('metric','cosine_normalized'),
                    ('model_path_at_build','test-model'),('dimension','2'),('model_fingerprint','test'),
                    ('image_dir_at_build',str(folder/'pictures'))])
                connection.execute('INSERT INTO images VALUES (?,?,?,?,?)',
                    ('same.jpg',dam_id,'hash',json.dumps({'brand_code':code,'product_id':'A001'}),b'12345678'))
            connection.close()
        for code,dam_id in [('DEMO','100'),('RIVER','200')]:
            result=self.request('GET','/api/dam/items',brand=code)[1]
            self.assertEqual(result['items'],[{'filename':'same.jpg','dam_asset_id':dam_id}])
            self.assertEqual(self.request('GET','/api/vector/status',brand=code)[1]['index']['count'],1)

if __name__=='__main__':unittest.main()
