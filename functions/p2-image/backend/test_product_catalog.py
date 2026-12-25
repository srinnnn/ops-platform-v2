import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from contextlib import closing

import numpy as np
from openpyxl import Workbook
from PIL import Image

import product_catalog as catalog
from dam_vector_store import initialize_db, search, sha256


class FakeEncoder:
    calls = 0
    def image(self, path):
        self.calls += 1
        return np.array([0, 1], dtype=np.float32)


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.database = self.root / 'catalog.sqlite'
        self.index = self.root / 'vectors.sqlite'
        self.prices = self.root / 'prices.sqlite'
        self.images = self.root / 'images'
        self.images.mkdir()
        self.original = self.images / 'DEMO_PRD_V2_A1_0001.jpg'
        Image.new('RGB', (8, 8), 'red').save(self.original)
        self.blue = self.root / 'blue.png'
        Image.new('RGB', (8, 8), 'blue').save(self.blue)
        self.encoder = FakeEncoder()
        self.uploads = []
        with closing(sqlite3.connect(self.index)) as db, db:
            initialize_db(db)
            db.executemany('INSERT INTO config VALUES (?,?)', {
                'schema_version': '2', 'model_fingerprint': 'test', 'model_path_at_build': str(self.root),
                'image_dir_at_build': str(self.images), 'dimension': '2', 'image_count': '1', 'metric': 'cosine_normalized',
            }.items())
            db.execute('INSERT INTO images VALUES (?,?,?,?,?)', (self.original.name, '100', sha256(self.original),
                json.dumps({'brand_code': 'DEMO', 'product_id': 'A1', 'image_type': 'PRODUCT', 'view': 'FRONT'}),
                np.array([1, 0], dtype=np.float32).tobytes()))

    def workbook(self, rows, headers=None):
        headers = headers or ['品牌', '货号', '标题', '商品主图', '吊牌价', '实际售价', '颜色']
        wb = Workbook()
        sheet = wb.active
        sheet.append(headers)
        for row in rows:
            sheet.append(row)
        path = self.root / f'snapshot_{len(list(self.root.glob("snapshot*")))}.xlsx'
        wb.save(path)
        wb.close()
        return path

    def preview(self, rows):
        source = self.workbook(rows)
        return catalog.preview(self.database, source, '最新商品大表.xlsx')

    def commit(self, rows):
        result = self.preview(rows)
        catalog.confirm(self.database, result['version']['id'])
        return result['version']['id']

    def upload(self, path):
        self.uploads.append(path.name)
        return str(200 + len(self.uploads))

    def run_batch(self, version, **kwargs):
        return catalog.process(self.database, self.index, self.prices, version, self.root / 'batches',
                               encoder_factory=lambda config: self.encoder, **kwargs)

    def image_rows(self):
        with closing(sqlite3.connect(self.index)) as db:
            return [(r[0], r[1], json.loads(r[2]), r[3]) for r in db.execute('SELECT filename,dam_asset_id,metadata_json,vector FROM images')]

    def test_baseline_reuses_existing_ids_and_preserves_visual_fields(self):
        version = self.commit([['4:DEMO', 'A1', '新标题', '', 199, 99, '黑色']])
        result = self.run_batch(version, upload=self.upload)
        self.assertEqual(self.encoder.calls, 0)
        self.assertEqual(self.uploads, [])
        row = self.image_rows()[0]
        self.assertEqual(row[1], '100')
        self.assertEqual(row[2]['semantic_name'], '新标题')
        self.assertEqual(row[2]['view'], 'FRONT')
        self.assertTrue((self.root / 'batches' / version / 'vector_before.sqlite').is_file())
        self.assertEqual(result['tasks'], [{'state': 'complete', 'count': 1}])

    def test_repeated_snapshot_and_run_are_idempotent(self):
        rows = [['DEMO', 'A1', '标题', '', 199, 99, '黑色']]
        version = self.commit(rows)
        self.run_batch(version)
        preview = self.preview(rows)
        self.assertEqual(preview['version']['summary']['unchanged'], 1)
        self.assertEqual(preview['version']['summary']['new'], 0)
        catalog.confirm(self.database, preview['version']['id'])
        self.run_batch(preview['version']['id'])
        self.run_batch(preview['version']['id'])
        self.assertEqual(len(self.image_rows()), 1)
        with closing(sqlite3.connect(self.prices)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM price_events').fetchone()[0], 1)

    def test_new_sku_same_picture_reuses_vector_and_dam_id(self):
        version = self.commit([['DEMO', 'A1', '旧款', '', '', '', ''],
                               ['DEMO', 'A2', '新款', str(self.original), '', '', '']])
        self.run_batch(version, upload=self.upload)
        rows = self.image_rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual({r[1] for r in rows}, {'100'})
        self.assertEqual(rows[0][3], rows[1][3])
        self.assertEqual(self.encoder.calls, 0)
        self.assertEqual(self.uploads, [])

    def test_new_picture_generates_one_vector_and_upload_then_retries_reuse(self):
        version = self.commit([['DEMO', 'A2', '新款', str(self.blue), '', '', '']])
        self.run_batch(version, upload=self.upload)
        self.run_batch(version, upload=self.upload)
        self.assertEqual(self.encoder.calls, 1)
        self.assertEqual(len(self.uploads), 1)
        self.assertEqual(len(self.image_rows()), 2)

    def test_remote_id_survives_failed_vector_backfill(self):
        version = self.commit([['DEMO', 'A2', '新款', str(self.blue), '', '', '']])
        original = catalog.allow_shared_ids
        failure = [False]
        def upload(path):
            failure[0] = True
            return self.upload(path)
        def fail_once(db):
            if failure[0]:
                failure[0] = False
                raise OSError('simulate backfill failure')
            original(db)
        with patch.object(catalog, 'allow_shared_ids', fail_once):
            result = self.run_batch(version, upload=upload)
        self.assertEqual(result['tasks'][0]['state'], 'failed')
        self.run_batch(version, upload=self.upload)
        self.assertEqual(len(self.uploads), 1)
        self.assertEqual(next(r[1] for r in self.image_rows() if r[2]['product_id'] == 'A2'), '201')

    def test_unknown_upload_result_requires_explicit_retry(self):
        version = self.commit([['DEMO', 'A2', '新款', str(self.blue), '', '', '']])
        def broken(path):
            self.uploads.append('uncertain')
            raise TimeoutError('remote outcome unknown')
        self.run_batch(version, upload=broken)
        self.run_batch(version, upload=self.upload)
        self.assertEqual(len(self.uploads), 1)
        self.run_batch(version, upload=self.upload, retry_unknown=True)
        self.assertEqual(len(self.uploads), 2)

    def test_missing_is_retained_hidden_from_current_search_and_reappears(self):
        version = self.commit([['DEMO', 'A1', '旧款', '', '', '', '']])
        self.run_batch(version)
        preview = self.preview([['DEMO', 'A2', '新款', '', '', '', '']])
        self.assertEqual(preview['version']['summary']['missing'], 1)
        catalog.confirm(self.database, preview['version']['id'])
        self.run_batch(preview['version']['id'])
        self.assertEqual(len(self.image_rows()), 1)
        self.assertFalse(self.image_rows()[0][2]['catalog_present'])
        vector = np.array([1, 0], dtype=np.float32)
        self.assertEqual(search(self.index, vector, {}, 10, include_history=False), [])
        self.assertEqual(len(search(self.index, vector, {}, 10, include_history=True)), 1)
        result = self.preview([['DEMO', 'A1', '旧款', '', '', '', '']])
        self.assertEqual(result['version']['summary']['reappeared'], 1)

    def test_image_replacement_preserves_history(self):
        version = self.commit([['DEMO', 'A1', '旧款', str(self.original), '', '', '']])
        self.run_batch(version)
        version = self.commit([['DEMO', 'A1', '旧款', str(self.blue), '', '', '']])
        self.run_batch(version, upload=self.upload)
        rows = self.image_rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual(sum(r[2].get('catalog_image_current', True) for r in rows), 1)
        self.assertEqual(next(r for r in rows if r[0] == self.original.name)[1], '100')

    def test_changed_price_keeps_history_and_missing_image_is_pending(self):
        version = self.commit([['DEMO', 'A1', '旧款', '', 199, 99, '']])
        self.run_batch(version)
        preview = self.preview([['DEMO', 'A1', '改名', '', 199, 89, ''], ['DEMO', 'A2', '缺图', '', '', '', '']])
        self.assertEqual(preview['version']['summary']['price_changed'], 1)
        catalog.confirm(self.database, preview['version']['id'])
        result = self.run_batch(preview['version']['id'])
        self.assertEqual(next(r for r in result['pending'] if r['sku'] == 'A2')['state'], 'waiting_image')
        with closing(sqlite3.connect(self.prices)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM price_events').fetchone()[0], 2)

    def test_stale_previews_rejected_and_confirmation_idempotent(self):
        first = self.preview([['DEMO', 'A1', '旧款', '', '', '', '']])
        second = self.preview([['DEMO', 'A2', '新款', '', '', '', '']])
        catalog.confirm(self.database, first['version']['id'])
        self.assertTrue(catalog.confirm(self.database, first['version']['id'])['already_confirmed'])
        with self.assertRaisesRegex(ValueError, '重新导入'):
            catalog.confirm(self.database, second['version']['id'])

    def test_validation_conflicting_duplicates_blank_identity_and_invalid_prices(self):
        for rows in [
            [['DEMO', 'A1', '名称一', '', '', '', ''], ['DEMO', 'A1', '名称二', '', '', '', '']],
            [['DEMO', '', '缺货号', '', '', '', '']],
            [['', 'A1', '缺品牌', '', '', '', '']],
            [['DEMO', 'A1', '坏价格', '', '', 'NaN', '']],
        ]:
            with self.assertRaises(ValueError):
                self.preview(rows)
        row = ['DEMO', 'A1', '一致', '', '', '', '']
        self.assertEqual(self.preview([row, row])['version']['summary']['duplicates'], 1)

    def test_missing_optional_column_preserves_prior_value(self):
        self.commit([['DEMO', 'A1', '旧款', '', '', '', '黑色']])
        source = self.workbook([['DEMO', 'A1', '旧款']], headers=['品牌', '货号', '标题'])
        result = catalog.preview(self.database, source, '精简列.xlsx')
        self.assertEqual(result['version']['summary']['unchanged'], 1)

    def test_named_images_can_fill_missing_picture_without_guessing(self):
        named = self.root / 'named'
        named.mkdir()
        path = named / 'DEMO_PRD_V2_A2_TYP-PRODUCT_VIEW-SIDE_0001.png'
        Image.new('RGB', (8, 8), 'green').save(path)
        version = self.commit([['DEMO', 'A2', '新款', '', '', '', '']])
        result = self.run_batch(version, named_dirs=[named], upload=self.upload)
        self.assertEqual(result['tasks'][0]['state'], 'complete')
        metadata = next(r[2] for r in self.image_rows() if r[2]['product_id'] == 'A2')
        self.assertEqual(metadata['view'], 'SIDE')

    def test_seasons_and_colors_remain_searchable_after_metadata_sync(self):
        source = self.workbook([['DEMO', 'A1', '外套', '秋冬', '黑色']],
                               headers=['品牌', '货号', '标题', '季节', '颜色'])
        result = catalog.preview(self.database, source, '季节.xlsx')
        version = result['version']['id']
        catalog.confirm(self.database, version)
        self.run_batch(version)
        result = search(self.index, np.array([1, 0], dtype=np.float32),
                        {'season': 'AUTUMN', 'color': 'BLACK'}, 10, include_history=False)
        self.assertEqual(len(result), 1)

    def test_prices_can_update_before_any_vector_index_exists(self):
        version = self.commit([['DEMO', 'A1', '旧款', '', 199, 99, '']])
        result = catalog.process(self.database, None, self.prices, version, self.root / 'batches')
        states = {r['name']: r['state'] for r in result['steps']}
        self.assertEqual(states['prices'], 'complete')
        self.assertEqual(states['metadata'], 'needs_attention')
        self.assertTrue(self.prices.is_file())

    def test_same_url_content_can_be_rechecked_without_reencoding_same_bytes(self):
        source = self.root / 'source.png'
        Image.new('RGB', (8, 8), 'green').save(source)
        rows = [['DEMO', 'A2', '新款', str(source), '', '', '']]
        version = self.commit(rows)
        self.run_batch(version, upload=self.upload)
        Image.new('RGB', (8, 8), 'blue').save(source)
        version = self.commit(rows)
        self.run_batch(version, upload=self.upload, recheck_sources=True)
        self.assertEqual(self.encoder.calls, 2)
        self.assertEqual(len(self.uploads), 2)
        self.assertEqual(len(self.image_rows()), 3)

    def test_replaced_pending_old_picture_is_not_uploaded(self):
        with closing(sqlite3.connect(self.index)) as db, db:
            db.execute('UPDATE images SET dam_asset_id=NULL')
        version = self.commit([['DEMO', 'A1', '旧款', str(self.original), '', '', '']])
        self.run_batch(version)
        version = self.commit([['DEMO', 'A1', '旧款', str(self.blue), '', '', '']])
        result = self.run_batch(version, upload=self.upload)
        self.assertEqual(len(self.uploads), 1)
        self.assertEqual(result['tasks'][0]['state'], 'complete')
        self.assertIsNone(next(r[1] for r in self.image_rows() if r[0] == self.original.name))


if __name__ == '__main__':
    unittest.main()
