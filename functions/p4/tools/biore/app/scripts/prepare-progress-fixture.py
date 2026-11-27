"""Prepare synthetic input for acceptance-progress-live.mjs; no merchant access."""
import json
import sys
from pathlib import Path

project=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(project/'tests'))
from test_core import plan
from test_gift_exports import fixture_batch

p=plan(modules=['calculation','coupon','gift','price','stock'],price_source='seller_common',
       price_label='当前普惠券后价',seller_price_basis_confirmed=True,price_tolerance='10',stock_remaining=100)
p.entries=[p.entries[0].model_copy(update={'id':f'entry-{n}','sku_id':str(5724392456314+n),
                                         'expected_gift_names':[]}) for n in range(100)]
output=project.parent/'_research/v0514-live-debug/seed.json'
output.parent.mkdir(parents=True,exist_ok=True)
output.write_text(json.dumps({'plan':p.model_dump(),'batch':fixture_batch(p,1)},ensure_ascii=False),encoding='utf-8')
