"""Synthetic dual-source input for acceptance-oms-ui.mjs; no merchant writes."""
import sys,json
from pathlib import Path
project=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(project/'tests'))
from test_core import plan
from test_oms_gifts import fixture
from test_gift_exports import fixture_batch
p=plan(modules=['gift'],gift_channel_mode='dual_separate',price_source='seller_common')
p.entries[0].expected_gift_names=[{'name':'构造赠品','quantity':1}]
b=fixture_batch(p,1);b['oms']=fixture(p)
target=project.parent/'_research/oms-readonly-20261023/ui/seed.private.json'
target.parent.mkdir(parents=True,exist_ok=True)
target.write_text(json.dumps({'plan':p.model_dump(),'batch':b},ensure_ascii=False),encoding='utf-8')
