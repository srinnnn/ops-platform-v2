"""Loopback acceptance harness: built UI + real native service, isolated synthetic data.

This replaces only Chrome's message transport and merchant catalogue reads. Never
registers a native host or touches the user's installed evidence directory.
"""
import json
import mimetypes
import os
import sqlite3
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

from reportlab.pdfgen.canvas import Canvas
from rituals_audit.native import NativeService

ROOT = Path(__file__).resolve().parents[1]
PORT = int(os.environ.get("RITUALS_ACCEPTANCE_PORT", "19114"))
ORIGIN = f"http://127.0.0.1:{PORT}"
EXTENSION = "chrome-extension://" + "a"*32 + "/"
BRIDGE = """<script>
const progressListeners=new Set();
window.chrome={runtime:{id:'acceptance',onMessage:{
 addListener:f=>progressListeners.add(f),removeListener:f=>progressListeners.delete(f)},sendMessage:async message=>{
 if(message.type==='RITUALS_AUDIT_RETRY')return {ok:true,result:{persisted:true}};
 if(message.type==='RITUALS_COLLECT_BOTH'){
  const emit=progress=>progressListeners.forEach(f=>f({type:'RITUALS_COLLECTION_PROGRESS',requestId:message.requestId,progress},{id:'acceptance'}));
  // Synthetic delayed progress exercises the built UI without contacting merchant backends.
  for(const phase of ['identity','catalogue','details','recheck']){
   for(const channel of ['mini_program','wechat_shop'])emit({channel,phase,
    completed:phase==='details'?(channel==='mini_program'?1:7):1,
    total:phase==='details'?(channel==='mini_program'?1:21):2,
    unit:phase==='details'?(channel==='mini_program'?'code':'product'):'page'});
   await new Promise(resolve=>setTimeout(resolve,1000));
  }
  return await (await fetch('/captures')).json();
 }
 return await (await fetch('/native',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
   id:message.payload?.event_id||crypto.randomUUID(),op:message.op,payload:message.payload,context:message.context})})).json();
}}};</script>"""


def main():
    with TemporaryDirectory(prefix="rituals-audit-acceptance-") as temp:
        home = Path(temp)
        snapshot=os.environ.get("RITUALS_ACCEPTANCE_SNAPSHOT")
        if snapshot:
            source=Path(snapshot).resolve()
            connection=sqlite3.connect(f"file:{(source/'audit.sqlite3').as_posix()}?mode=ro",uri=True)
            destination=sqlite3.connect(home/'audit.sqlite3')
            try:connection.backup(destination)
            finally:connection.close();destination.close()
            (home/'audit-created.json').write_bytes((source/'audit-created.json').read_bytes())
        (home / "client.json").write_text(json.dumps({"allowed_origins": [EXTENSION], "device_id": "acceptance-device"}))
        service = NativeService(home, EXTENSION)
        stream = BytesIO(); canvas = Canvas(stream)
        canvas.drawString(40, 700, "TU 00765432 CNY 19.90"); canvas.showPage(); canvas.save()
        sample = stream.getvalue()

        class Handler(BaseHTTPRequestHandler):
            def reply(self, data, mime="application/json"):
                if not isinstance(data, bytes): data = json.dumps(data, ensure_ascii=False).encode()
                self.send_response(200); self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)

            def do_POST(self):
                if self.path != "/native" or self.headers.get("Origin") != ORIGIN or self.headers.get("Content-Type") != "application/json":
                    self.send_error(403); return
                try:
                    message = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.reply({"ok": True, "result": service.handle(message)})
                except Exception as error: self.reply({"ok": False, "error": str(error)})

            def do_GET(self):
                if self.path == "/sample.pdf": self.reply(sample, "application/pdf"); return
                if self.path == "/snapshot":
                    from rituals_audit.verify_export import verify_export
                    self.reply({"chain": service.audit.check(), "events": [dict(r) for r in service.audit.db.execute("SELECT * FROM events")],
                        "exports": [{"name": p.name, "valid": verify_export(json.loads(p.read_bytes()))["valid"]} for p in (home / "exports").glob("*.json")]}); return
                if self.path == "/captures":
                    self.reply({"ok": True, "result": [{"channel": channel, "shop_id": "acceptance-shop", "shop_name": "Synthetic Rituals",
                        "page_url": "https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary" if channel == "mini_program" else "https://store.weixin.qq.com/shop/goods/list",
                        "adapter_version": "acceptance", "requested_codes": ["00765432"], "complete": True, "errors": [], "captured_at": time.time(),
                        "product_count": 1, "items": [{"product_id": "synthetic", "product_title": "Test gift", "sku_id": "sku", "sku_code": "00765432",
                            "specification": "single", "price_minor": 1990, "live": True, "verified": True, "revision": "test-v1"}]} for channel in ["mini_program", "wechat_shop"]]}); return
                relative = "panel.html" if self.path == "/" else self.path.lstrip("/").split("?")[0]
                target = (ROOT / "extension/dist" / relative).resolve()
                if not target.is_relative_to((ROOT / "extension/dist").resolve()) or not target.is_file(): self.send_error(404); return
                data = target.read_bytes()
                if target.suffix == ".html": data = data.replace(b"<head>", ("<head>"+BRIDGE).encode())
                self.reply(data, mimetypes.guess_type(target.name)[0] or "application/octet-stream")

        try: HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
        finally: service.close()


if __name__ == "__main__": main()
