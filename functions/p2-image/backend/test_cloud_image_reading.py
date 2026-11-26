from contextlib import closing
from io import BytesIO
import sqlite3
from unittest.mock import Mock, patch
from openpyxl import load_workbook
from test_strict_product_images import StrictImagesTests, server

class CloudImageTests(StrictImagesTests):
    def test_base_style_matches_numbered_skus(self):
        with closing(sqlite3.connect(self.index)) as db, db:
            db.execute("UPDATE images SET metadata_json=json_set(metadata_json,'$.product_id','A100-1')")
        self.assertEqual([r['filename'] for r in self.request('A100',True)['results']],['A100.jpg'])

    def test_style_does_not_match_neighboring_number_or_letters(self):
        for sku in ['A1009','A100X','A100-OTHER']:
            with closing(sqlite3.connect(self.index)) as db, db:
                db.execute("UPDATE images SET metadata_json=json_set(metadata_json,'$.product_id',?)",(sku,))
            self.assertEqual(self.request('A100',True)['results'],[])

    def test_exact_numbered_sku_does_not_match_other_numbered_sku(self):
        with closing(sqlite3.connect(self.index)) as db, db:
            db.execute("UPDATE images SET metadata_json=json_set(metadata_json,'$.product_id','A100-10')")
        self.assertEqual(self.request('A100-1',True)['results'],[])

    def test_linked_sku_search_does_not_request_signed_urls(self):
        with closing(sqlite3.connect(self.index)) as db, db:
            db.execute("UPDATE images SET dam_asset_id='123'")
        self.handler._dam_module=Mock(side_effect=AssertionError('Search must not call DAM'))
        result=self.request('A100',True)
        self.assertEqual(result['results'][0]['dam_asset_id'],'123')
        self.assertEqual(result['dam_image_status'],'ok')
        self.assertNotIn('dam_image_url',result['results'][0])
        self.handler._dam_module.assert_not_called()

    def test_excel_still_uses_fresh_dam_url(self):
        from product_list import build_product_list_file
        with closing(sqlite3.connect(self.index)) as db, db:
            db.execute("UPDATE images SET dam_asset_id='123'")
        resolver=Mock(return_value={'123':'https://example.com/fresh.jpg'})
        data={'records':[{'filename':'A100.jpg','values':{'平台ID':'000123','货号':'A100','到手价':0}}]}
        files=build_product_list_file(data,self.index,resolver)
        sheet=load_workbook(BytesIO(files['商品清单.xlsx'])).active
        self.assertEqual(sheet.cell(2,4).value,'https://example.com/fresh.jpg')
        self.assertEqual(sheet.cell(2,1).value,'000123')
        resolver.assert_called_once_with(['123'])
