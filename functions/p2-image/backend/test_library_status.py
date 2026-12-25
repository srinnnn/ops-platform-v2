from array import array
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from image_naming_ui.library_status import library_status


class LibraryStatusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root/'brands.json').write_text(json.dumps({'version':1,'brands':[
            {'code':'DEMO','name':'示例甲','aliases':[]},
            {'code':'RIVER','name':'示例乙','aliases':[]}]}), encoding='utf-8')
        self.data = self.root/'brands'/'DEMO'/'data'
        folder = self.data/'vector_indexes'; folder.mkdir(parents=True)
        self.path = folder/'images_test.sqlite'
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT)')
            db.executemany('INSERT INTO config VALUES (?,?)', [('dimension','2'),
                ('vector_updated_at','2026-10-14T10:00:00+08:00'),
                ('metadata_updated_at','2026-10-15T10:00:00+08:00')])
            db.execute('CREATE TABLE images(filename TEXT,dam_asset_id TEXT,metadata_json TEXT,vector BLOB)')
            db.execute('INSERT INTO images VALUES (?,?,?,?)', ('DEMO_PRD_V2_A1_0001.jpg','100',
                       json.dumps({'brand_code':'DEMO','product_id':'A1'}),array('f',[1,0]).tobytes()))
        (self.data/'active_vector_db.txt').write_text(self.path.name)

    def test_real_counts_and_empty_brand_and_read_only(self):
        before = hashlib.sha256(self.path.read_bytes()).hexdigest()
        first, second = library_status(self.root)['brands']
        self.assertEqual((first['count'],first['state'],first['metadataIssues']),(1,'good',0))
        self.assertEqual(first['metadataUpdated'],'2026-10-15T10:00:00+08:00')
        self.assertEqual(second['state'],'empty')
        self.assertEqual(hashlib.sha256(self.path.read_bytes()).hexdigest(),before)

    def test_metadata_issues_count_images_once(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE images SET dam_asset_id=NULL,metadata_json='{}'")
        first = library_status(self.root)['brands'][0]
        self.assertEqual(first['state'],'warning')
        self.assertEqual(first['metadataIssues'],1)
        self.assertEqual(first['checks']['missing_dam'],1)
        self.assertTrue(first['vectorOK'])

    def test_invalid_vector_and_corrupt_metadata(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE images SET vector=?,metadata_json='broken'",(array('f',[float('nan'),0]).tobytes(),))
        first = library_status(self.root)['brands'][0]
        self.assertEqual(first['state'],'warning')
        self.assertFalse(first['vectorOK'])
        self.assertEqual(first['checks']['invalid_metadata'],1)

    def test_missing_selected_database_is_warning_not_unbuilt(self):
        (self.data/'active_vector_db.txt').write_text('missing.sqlite')
        first = library_status(self.root)['brands'][0]
        self.assertEqual(first['state'],'warning')
        self.assertIsNone(first['count'])

    def test_no_timestamp_is_not_inferred_from_file_modification(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM config WHERE key LIKE '%updated_at'")
        first = library_status(self.root)['brands'][0]
        self.assertIsNone(first['metadataUpdated'])
        self.assertIsNone(first['vectorUpdated'])

    def test_product_association_uses_current_catalog(self):
        with closing(sqlite3.connect(self.data/'product_catalog.sqlite')) as db, db:
            db.execute('CREATE TABLE products(brand TEXT,sku TEXT)')
            db.execute("INSERT INTO products VALUES ('DEMO','A2')")
        first = library_status(self.root)['brands'][0]
        self.assertEqual(first['checks']['missing_product'],1)

    def test_selected_database_does_not_switch_to_newer_file(self):
        (self.data/'vector_indexes'/'images_new.sqlite').write_bytes(b'broken')
        self.assertEqual(library_status(self.root)['brands'][0]['state'],'good')

    def test_update_timestamp_is_transactional_and_metadata_preserves_vector_time(self):
        from dam_vector_store import record_library_update
        with closing(sqlite3.connect(self.path)) as db:
            before = dict(db.execute('SELECT key,value FROM config'))
            with self.assertRaises(RuntimeError), db:
                record_library_update(db, vector=True)
                raise RuntimeError('failed write')
            self.assertEqual(dict(db.execute('SELECT key,value FROM config')), before)
            with db:
                record_library_update(db)
            after = dict(db.execute('SELECT key,value FROM config'))
            self.assertEqual(after['vector_updated_at'], before['vector_updated_at'])
            self.assertNotEqual(after['metadata_updated_at'], before['metadata_updated_at'])
