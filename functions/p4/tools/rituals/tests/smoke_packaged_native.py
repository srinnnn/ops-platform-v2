"""Run the actual Windows release binary through Chrome's native-message framing."""
import json
import hashlib
import os
import struct
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from io import BytesIO

from reportlab.pdfgen.canvas import Canvas

from rituals_audit.local_audit import LocalAudit
from rituals_audit import __version__
from rituals_audit.models import fingerprint


def main(executable: Path):
    origin = "chrome-extension://" + "a" * 32 + "/"
    with TemporaryDirectory() as folder:
        home = Path(folder) / "RitualsPriceAudit"
        home.mkdir()
        (home / "client.json").write_text(json.dumps({"allowed_origins": [origin], "device_id": "smoke-device"}))
        message = json.dumps({"id": "smoke", "op": "health", "payload": {}}).encode()
        env = os.environ.copy()
        env["LOCALAPPDATA"] = folder
        process = subprocess.run([str(executable), origin], input=struct.pack("<I", len(message)) + message,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=30)
        if process.returncode:
            raise RuntimeError(process.stderr.decode(errors="replace")[-2000:])
        size = struct.unpack("<I", process.stdout[:4])[0]
        response = json.loads(process.stdout[4:4 + size])
        assert response["id"] == "smoke" and response["ok"], response
        assert response["result"]["storage"] == "local" and response["result"]["audit"]["valid"]
        assert response["result"]["version"] == __version__
        assert len(process.stdout) == 4 + size
        assert (home / "audit.sqlite3").exists()
        local = LocalAudit(home)
        manifest = {"selected_pages": {}, "source_digests": []}
        standard = local.put_standard("batch", {"rows": [], "candidate_manifest_sha256": fingerprint(manifest)}, manifest)
        binding = local.put_binding({"standard_id": standard["standard_id"]})
        run = local.put_run({"standard_id": standard["standard_id"], "binding_id": binding["binding_id"]},
                            {"status": "INCOMPLETE"})
        archive = home / "export.json"
        archive.write_text(json.dumps(local.export(run["run_id"]), ensure_ascii=False), encoding="utf-8")
        local.close()
        verified = subprocess.run([str(executable), "--verify-export", str(archive)],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
        assert verified.returncode == 0, verified.stdout.decode(errors="replace")
        assert json.loads(verified.stdout)["valid"]
        # Exercise the new batch path in the binary, with synthetic data in the same isolated home.
        stream=BytesIO();canvas=Canvas(stream);canvas.drawString(40,700,"TU 00765432 CNY 19.90");canvas.save()
        data=stream.getvalue();digest=hashlib.sha256(data).hexdigest()
        (home/"evidence").mkdir(exist_ok=True);(home/"evidence"/(digest+".pdf")).write_bytes(data)
        row={"code":"00765432","name":"Smoke gift","specification":"single","price_minor":1990,
            "channels":["mini_program","wechat_shop"],"source_regions":[{"document_sha256":digest,"page":1,
                "bbox":[0,0,1,1],"text":"TU 00765432 CNY 19.90","method":"text"}],"confirmation_note":"Synthetic smoke only"}
        manifest={"source_digests":[digest],"selected_pages":{digest:[1]}}
        local=LocalAudit(home)
        standard=local.put_standard("TEST-packaged-batch",{"batch_id":"TEST-packaged-batch","rows":[row],"candidate_manifest_sha256":fingerprint(manifest)},manifest)
        local.close()
        def request(op,payload):
            raw=json.dumps({"id":"batch-smoke","op":op,"payload":payload}).encode()
            process=subprocess.run([str(executable),origin],input=struct.pack("<I",len(raw))+raw,
                stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env,timeout=30)
            assert process.returncode==0,process.stderr.decode(errors="replace")
            size=struct.unpack("<I",process.stdout[:4])[0];reply=json.loads(process.stdout[4:4+size])
            assert reply["ok"],reply
            return reply["result"]
        captures=[]
        import time
        for channel,url in [("mini_program","https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary"),
                            ("wechat_shop","https://store.weixin.qq.com/shop/goods/list")]:
            captures.append({"channel":channel,"shop_id":"smoke-shop","shop_name":"Smoke shop","page_url":url,
                "adapter_version":"smoke","requested_codes":["00765432"],"complete":True,"errors":[],
                "captured_at":time.time(),"product_count":1,"items":[{"product_id":"product","product_title":"Gift",
                "sku_id":"sku","sku_code":"00765432","specification":"single","price_minor":1990,"live":True,"verified":True,"revision":None}]})
        run=request("inspect_batch",{"standard_id":standard["standard_id"],"captures":captures})
        assert run["result"]["status"]=="PASS",run
        exported=request("export_batch",{"run_id":run["run_id"]})
        assert set(exported["files"])=={"html","csv","json"}
        verified=subprocess.run([str(executable),"--verify-export",exported["files"]["json"]["path"]],
            stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
        assert verified.returncode==0 and json.loads(verified.stdout)["valid"]
        timeline=request("audit_query",{"filters":{"batch_id":"TEST-packaged-batch"}})
        assert timeline["events"] and timeline["versions"]
        history=request("audit_run",{"run_id":run["run_id"]})
        assert history["result"]["status"]=="PASS"
        copied=request("audit_export",{"filters":{"batch_id":"TEST-packaged-batch"}})
        verified=subprocess.run([str(executable),"--verify-export",copied["path"]],
            stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=30)
        assert verified.returncode==0 and json.loads(verified.stdout)["valid"]
        readable=request("audit_business",{})
        assert Path(readable["storage"]["home"])==home.resolve()
        assert readable["rows"] and "操作时间" in readable["headers"][13]
        readable_export=request("export_audit_csv",{})
        assert set(readable_export["files"])=={"csv","html"}
        import csv
        with Path(readable_export["files"]["csv"]["path"]).open(encoding="utf-8-sig",newline="") as file:
            copied_rows=list(csv.reader(file))
        assert any(r[21]=="TEST-packaged-batch" and r[2]=="19.90" for r in copied_rows[1:])
        assert all(r[13].endswith("（北京时间）") for r in copied_rows[1:] if r[13])
        assert all(r[22].endswith("（北京时间）") for r in copied_rows[1:] if r[22])
        work=request("work_load",{})
        saved=request("work_save",{"work_id":work["work_id"],"expected_revision":work["revision"],
            "data":{"schema_version":1,"batch":"TEST-packaged-resume","batchDraft":{"run":run,"acknowledged":False}}})
        assert request("work_load",{})["data"]==saved["data"]
        fresh=request("work_new",{"work_id":saved["work_id"],"expected_revision":saved["revision"]})
        assert fresh["data"]=={} and fresh["previous"]["work_id"]==saved["work_id"]
        restored=request("work_new",{"work_id":fresh["work_id"],"expected_revision":fresh["revision"],"target_id":saved["work_id"]})
        assert restored["data"]==saved["data"]
        status=subprocess.run([str(executable),"--audit-status"],stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env,timeout=30)
        assert status.returncode==0 and json.loads(status.stdout)["valid"],status.stdout.decode(errors="replace")
        backup=Path(folder)/"backup"
        backed=subprocess.run([str(executable),"--backup-audit",str(backup)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env,timeout=30)
        assert backed.returncode==0 and json.loads(backed.stdout)["valid"],backed.stdout.decode(errors="replace")
        restored_audit=LocalAudit(backup)
        from rituals_audit.workspace import Workspaces
        assert Workspaces(restored_audit).load()["data"]==saved["data"]
        restored_audit.close()
        print(f"Packaged {__version__}: native framing, batch PASS, Chinese CSV/HTML, timeline, offline integrity, work restart/new/restore, diagnostics and backup restore passed (isolated synthetic data)")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
