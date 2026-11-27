import http.client
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
from types import SimpleNamespace
import unittest
import uuid
from unittest.mock import patch

from openpyxl import Workbook
import brand_registry as brands
import product_catalog
from dam_vector_store import initialize_db

class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.registry=brands.Registry(self.root,[7156])

    def test_register_persist_and_no_data_copy(self):
        (self.root/'sentinel.txt').write_text('ANTA')
        self.registry.add('李宁','lining',['李宁儿童'])
        new=brands.Registry(self.root)
        self.assertEqual(new.get('LINING')['aliases'],['李宁儿童'])
        self.assertEqual(list(new.data_dir('LINING').iterdir()),[])
        self.assertEqual(new.data_dir('ANTA'),self.root)

    def test_invalid_duplicate_names_and_paths_rejected(self):
        for code in ['../ANTA','X','A_B','A'*17]:
            with self.assertRaises(ValueError): self.registry.add('test',code)
        with self.assertRaises(ValueError): self.registry.add('安踏','OTHER')
        with self.assertRaises(ValueError): self.registry.add('Other','ANTA')
        self.registry.add('李宁','LINING')
        with self.assertRaises(ValueError): self.registry.update_aliases('LINING',['安踏儿童'])
        with self.assertRaises(ValueError): self.registry.get('UNKNOWN')

    def test_scoped_pools_and_foreign_pool_rejected(self):
        self.registry.add('李宁','LINING')
        module=SimpleNamespace(load_config=lambda:{'allowed_folder_ids':[7156,8000],'secret':'hidden'})
        scoped=brands.ScopedDam(module,self.registry,'LINING')
        self.assertEqual(scoped.load_config()['allowed_folder_ids'],[])
        with self.assertRaises(ValueError): self.registry.add_pool('LINING',7156,module)
        with patch('dam_folder_settings.add'):
            self.assertTrue(self.registry.add_pool('LINING',8000,module)['added'])
            self.assertFalse(self.registry.add_pool('LINING',8000,module)['added'])
        self.assertEqual(scoped.load_config()['allowed_folder_ids'],[8000])
        self.assertEqual(self.registry.get('ANTA')['folder_ids'],[7156])

    def workbook(self,brand,sku='A001'):
        p=self.root/(uuid.uuid4().hex+'.xlsx')
        w=Workbook();w.active.append(['品牌','货号','标题','实际售价'])
        w.active.append([brand,sku,'商品',99]);w.save(p);w.close()
        return p

    def test_snapshot_brand_validation_and_code_mapping(self):
        self.registry.add('李宁','LINING',['李宁儿童'])
        row=product_catalog.read_snapshot(self.workbook('李宁儿童'),self.registry.get('LINING'))[0]
        self.assertEqual(next(iter(row.values()))['brand_code'],'LINING')
        with self.assertRaises(ValueError): product_catalog.read_snapshot(self.workbook('安踏'),self.registry.get('LINING'))

    def test_brand_alias_change_keeps_same_product(self):
        self.registry.add('李宁','LINING',['李宁儿童'])
        database=self.registry.data_dir('LINING')/'product_catalog.sqlite'
        first=product_catalog.preview(database,self.workbook('李宁'),'first',brand=self.registry.get('LINING'))
        product_catalog.confirm(database,first['version']['id'])
        second=product_catalog.preview(database,self.workbook('李宁儿童'),'second',brand=self.registry.get('LINING'))
        self.assertEqual(second['version']['summary']['unchanged'],1)
        self.assertEqual(second['version']['summary']['missing'],0)

class GatewayTests(RegistryTests):
    def setUp(self):
        super().setUp()
        self.source=Path(__file__).parent/'image_naming_ui/server.py'
        spec=importlib.util.spec_from_file_location('_brand_test_'+uuid.uuid4().hex,self.source)
        self.module=importlib.util.module_from_spec(spec)
        self.module._BRAND_CONTEXT={'registry':self.registry,'code':'ANTA'}
        spec.loader.exec_module(self.module)
        self.httpd=self.module.Workbench(('127.0.0.1',0))
        self.httpd.gateway=brands.Gateway(self.httpd,self.source,self.registry)
        self.thread=threading.Thread(target=self.httpd.serve_forever,daemon=True);self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.httpd.shutdown();self.httpd.gateway.close();self.httpd.server_close();self.thread.join()
        import gc
        gc.collect()

    def request(self,method,path,body=None,brand='ANTA',token=None,referer=False):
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
        status,result=self.request('POST','/api/brands/add',{'code':'LINING','name':'李宁'},token=token)
        self.assertEqual(status,200,result)

    def test_empty_brand_isolation_and_referer_routing(self):
        self.register()
        first=self.request('GET','/api/config')[1]
        other=self.request('GET','/api/config',brand='LINING')[1]
        self.assertNotEqual(first['data_dir'],other['data_dir'])
        self.assertNotEqual(first['token'],other['token'])
        self.assertFalse(other['has_input'])
        self.assertEqual(self.request('GET','/api/vector/status',brand='LINING')[1]['databases'],[])
        self.assertEqual(self.request('GET','/api/huopan/boards',brand='LINING')[1]['boards'],[])
        self.assertEqual(self.request('GET','/api/config',brand='LINING',referer=True)[1]['brand']['code'],'LINING')
        self.assertEqual(self.request('GET','/api/config',brand='UNKNOWN')[0],400)
        self.assertEqual(self.request('POST','/api/vector/select',{'database':'other.sqlite'},brand='LINING',token=first['token'])[0],403)

    def test_independent_full_snapshots_and_prices(self):
        self.register()
        for code,name,sku in [('ANTA','安踏','A001'),('LINING','李宁','A001')]:
            config=self.request('GET','/api/config',brand=code)[1]
            status,result=self.request('PUT','/api/catalog/file?name=latest.xlsx',self.workbook(name,sku).read_bytes(),code,config['token'])
            self.assertEqual(status,200,result)
            version=result['version']['id']
            self.assertEqual(self.request('POST','/api/catalog/confirm',{'version_id':version},code,config['token'])[0],200)
        anta_db=self.root/'product_catalog.sqlite'
        before=anta_db.read_bytes()
        config=self.request('GET','/api/config',brand='LINING')[1]
        status,result=self.request('PUT','/api/catalog/file?name=next.xlsx',self.workbook('李宁','B001').read_bytes(),'LINING',config['token'])
        self.assertEqual(status,200,result)
        self.assertEqual(result['version']['summary']['missing'],1)
        self.assertEqual(anta_db.read_bytes(),before)
        status,result=self.request('PUT','/api/catalog/file?name=wrong.xlsx',self.workbook('安踏').read_bytes(),'LINING',config['token'])
        self.assertEqual(status,400,result)
        file=self.workbook('李宁')
        status,result=self.request('POST','/api/price/import',{'path':str(file)},'LINING',config['token'])
        self.assertEqual(status,200,result)
        self.assertEqual(self.request('GET','/api/price/status',brand='ANTA')[1]['priced'],0)
        self.assertEqual(self.request('GET','/api/price/status',brand='LINING')[1]['priced'],1)

    def test_registry_mutation_needs_management_token(self):
        status,result=self.request('POST','/api/brands/add',{'code':'LINING','name':'李宁'},token='invalid')
        self.assertEqual(status,403,result)
        self.assertEqual(len(self.registry.list()),1)

    def test_vector_and_dam_id_routes_use_only_selected_brand(self):
        self.register()
        for code,dam_id in [('ANTA','100'),('LINING','200')]:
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
        for code,dam_id in [('ANTA','100'),('LINING','200')]:
            result=self.request('GET','/api/dam/items',brand=code)[1]
            self.assertEqual(result['items'],[{'filename':'same.jpg','dam_asset_id':dam_id}])
            self.assertEqual(self.request('GET','/api/vector/status',brand=code)[1]['index']['count'],1)

if __name__=='__main__':unittest.main()
