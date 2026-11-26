"""Isolated UI fixture server; no merchant access or production data."""
import json
import sys
from pathlib import Path
import uvicorn
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tests'))
from test_core import plan
from test_acknowledgements import finished
from biore_review.api import create_app
root=Path(__file__).resolve().parents[2]/'_research'/'acknowledgements-20261023'
root.mkdir(exist_ok=True,parents=True)
app=create_app(root/'data','isolated-ui-test',background=False,minimum_free=0,local_origin='http://127.0.0.1:19129')
rid,findings=finished(app.state.service,18)
(root/'context.private.json').write_text(json.dumps({'run_id':rid,'origin':'http://127.0.0.1:19129','ui_token':'isolated-ui-test'}),encoding='utf-8')
uvicorn.run(app,host='127.0.0.1',port=19129)
