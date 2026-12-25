from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import numpy as np
from dam_vector_store import initialize_db

if os.environ.get('STAGED_SERVER'):
    spec = importlib.util.spec_from_file_location('strict_server', os.environ['STAGED_SERVER'])
    server = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(server)
else:
    from image_naming_ui import server


class StrictImagesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.index = self.root / 'vectors.sqlite'
        self.catalog = self.root / 'catalog.sqlite'
        self.patcher = patch.object(server, 'CATALOG_DB', self.catalog)
        self.patcher.start(); self.addCleanup(self.patcher.stop)
        with closing(sqlite3.connect(self.index)) as db, db:
            initialize_db(db)
            db.executemany('INSERT INTO config VALUES (?,?)', {
                'schema_version':'2', 'model_path_at_build':str(self.root),
                'model_fingerprint':'test', 'dimension':'2', 'image_count':'1',
                'image_dir_at_build':str(self.root), 'metric':'cosine_normalized'}.items())
            db.execute('INSERT INTO images VALUES (?,?,?,?,?)', ('A100.jpg', None, 'hash',
                json.dumps({'product_id':'A100', 'product_model':'MODEL10', 'brand_code':'SAMPLE'}),
                np.array([1,0], dtype=np.float32).tobytes()))
        self.handler = server.Handler.__new__(server.Handler)
        self.handler._json = Mock()
        self.handler._ocr_text_match = Mock(return_value={})
        import threading
        self.handler.server = SimpleNamespace(
            vector_job_lock=threading.Lock(), encoder=SimpleNamespace(text=lambda _: np.array([1,0])),
            encoder_dir=self.root, verified_fingerprint='test', semantic_matcher=object(),
            semantic_matcher_key=(str(self.index.resolve()), self.index.stat().st_mtime_ns))

    def request(self, query, exact=False, filters=None):
        parsed = dict(filters=filters or {}, issues=[], unrecognized_terms=[],
                      visual_query='', recognized_conditions=[], price_min=None, price_max=None)
        with patch.object(server, 'selected_vector_db', return_value=self.index), \
             patch.object(server, 'answer_price_question', return_value=None), \
             patch.object(server, 'parse_query', return_value=parsed), \
             patch.object(server, 'current_prices', return_value=[]):
            self.handler._vector_search({'query':query, 'exact_product':exact})
        return self.handler._json.call_args.args[0]

    def test_unknown_sku_never_returns_similar_image(self):
        result = self.request('A1009')
        self.assertEqual(result['results'], [])
        self.assertIn('\u65e0\u56fe\u7247', result['message'])
        self.handler._ocr_text_match.assert_not_called()

    def test_exact_sku_returns_only_its_image_and_skips_ocr(self):
        result = self.request('a100', True)
        self.assertEqual([r['filename'] for r in result['results']], ['A100.jpg'])
        self.handler._ocr_text_match.assert_not_called()

    def test_model_number_matches_exact_metadata(self):
        result = self.request('MODEL10', True)
        self.assertEqual([r['filename'] for r in result['results']], ['A100.jpg'])

    def test_explicit_non_numeric_unknown_code_is_empty(self):
        self.assertEqual(self.request('NEW_SKU', True)['results'], [])

    def test_unmatched_conditions_never_relax_filters(self):
        result = self.request('red coat', filters={'color':['RED']})
        self.assertEqual(result['results'], [])

    def test_new_catalog_product_name_has_no_substitute_image(self):
        with closing(sqlite3.connect(self.catalog)) as db, db:
            db.execute('CREATE TABLE products (sku TEXT,data TEXT,present INTEGER)')
            db.execute('INSERT INTO products VALUES (?,?,1)', ('A999',json.dumps({'name':'New coat'})))
        self.assertEqual(self.request('New coat')['results'], [])
        self.assertEqual(self.request('find A999 please')['results'], [])

    def test_no_vector_database_returns_no_image_for_product(self):
        with patch.object(server,'selected_vector_db',return_value=None), \
             patch.object(server,'answer_price_question',return_value=None):
            self.handler._vector_search({'query':'A999','exact_product':True})
        self.assertEqual(self.handler._json.call_args.args[0]['results'], [])

    def test_history_image_is_not_used_as_current_product_image(self):
        with closing(sqlite3.connect(self.index)) as db, db:
            db.execute('UPDATE images SET metadata_json=?',
                       (json.dumps({'product_id':'A100','catalog_image_current':False}),))
        self.assertEqual(self.request('A100',True)['results'], [])

if __name__ == '__main__':
    unittest.main()
