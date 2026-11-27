"""Run the real application against isolated, retained acceptance data."""
import hashlib
import json
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from biore_review.api import create_app

project = Path(__file__).resolve().parents[1]
workspace = project.parent
root = Path(sys.argv[1]).resolve()
port=int(sys.argv[2]) if len(sys.argv)>2 else 19112
root.mkdir(parents=True, exist_ok=True)
token = secrets.token_urlsafe(32)
context = {
    "purpose": "只读端到端验收，隔离测试数据；不构成业务批准",
    "started_at": datetime.now(timezone.utc).isoformat(),
    "data_dir": str(root / "data"),
    "ui_token": token,
    "origin": f"http://127.0.0.1:{port}",
    "original_sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                        for p in workspace.glob("*.xlsx")},
}
(root / "context.private.json").write_text(json.dumps(context, ensure_ascii=False, indent=2), encoding="utf-8")
app = create_app(root / "data", ui_token=token,local_origin=context["origin"])
app.state.store.event("ACCEPTANCE_SESSION_STARTED", {"purpose": context["purpose"]})
server=uvicorn.Server(uvicorn.Config(app,host="127.0.0.1",port=port,log_level="warning",access_log=False))
def request_shutdown():server.should_exit=True
app.state.request_shutdown=request_shutdown
server.run()
