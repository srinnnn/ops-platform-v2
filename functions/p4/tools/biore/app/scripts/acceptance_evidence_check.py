"""Check retained real evidence and run clearly labelled local fault replays."""
import copy
import hashlib
import io
import json
import shutil
import sqlite3
import sys
import zipfile
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"backend"))
from biore_review.engine import compare_observation
from biore_review.models import PlanInput
from biore_review.store import Store, IntegrityError

root=Path(__file__).resolve().parents[2]/"_research"/"acceptance-20261021"
ctx=json.loads((root/"context.private.json").read_text(encoding="utf8"))
client=httpx.Client(base_url="http://127.0.0.1:19112/api/v1",headers={"Authorization":"Bearer "+ctx["ui_token"]})
d=client.get("/dashboard");d.raise_for_status();d=d.json()
run=next(r for r in d["runs"] if r.get("auto_collection")=="COMPLETED" and r["status"]=="COMPLETED" and r.get("report",{}).get("expected")==12)
doc=next(p for p in d["plans"] if p["id"]==run["plan_id"])
plan=PlanInput.model_validate({k:v for k,v in doc.items() if k in PlanInput.model_fields})
assert run["report"]["counts"]=={"PASS":10,"UNKNOWN":2}
assert not run["connection_gaps"]
assert len(run["observations"])==8
assert all(o["data"]["total"]==22 and o["data"]["pages"]==[1,2,3] for o in run["observations"] if o["module"]=="coupon")
checks=[]

def replay(name,module,mutate,expected):
    p=plan.model_copy(deep=True)
    e=p.entries[0]
    o=copy.deepcopy(next(o for o in run["observations"] if o["module"]==module and o["entry_id"]==e.id))
    mutate(p,e,o)
    # Evaluate the same evidence at its original report time; replay never rewrites the real journal.
    result=compare_observation(p,e,module,o,evaluated_at=datetime.fromisoformat(run["report"]["calculated_at"]))
    assert result["status"]==expected,(name,result)
    checks.append({"case":name,"status":result["status"],"reason":result["reason"],"kind":"本地构造差异重放，不是后台真实故障"})

replay("真实当前券与机制表金额一致","coupon",lambda p,e,o:None,"PASS")
replay("错券金额精确检出","coupon",lambda p,e,o:e.expected_coupons[0].update(amount="12.01"),"FAIL")
def threshold(p,e,o):
    p.coupon_fields=["amount","threshold"];e.expected_coupons[0]["threshold"]="110"
replay("构造错门槛检出","coupon",threshold,"FAIL")
def window(p,e,o):
    p.coupon_fields=["amount","use_start"];e.expected_coupons[0]["use_start"]="2026-10-20T20:01:00+08:00"
replay("构造错使用窗口检出","coupon",window,"FAIL")
def missing(p,e,o):
    o["data"]["coupons"]=[c for c in o["data"]["coupons"] if c["coupon_id"]!="148245525847"]
    o["data"]["total"]=len(o["data"]["coupons"])
replay("构造漏券检出","coupon",missing,"FAIL")
replay("分页数量不符禁止通过","coupon",lambda p,e,o:o["data"].update(total=999),"UNKNOWN")
def duplicate(p,e,o):
    o["data"]["coupons"].append(copy.deepcopy(o["data"]["coupons"][0]));o["data"]["total"]+=1
replay("重复券ID禁止通过","coupon",duplicate,"UNKNOWN")
replay("错店铺禁止通过","coupon",lambda p,e,o:o.update(shop_name="其他店铺"),"UNKNOWN")
replay("过期证据禁止通过","coupon",lambda p,e,o:o.update(captured_at=(datetime.fromisoformat(o["captured_at"])-timedelta(days=1)).isoformat()),"UNKNOWN")
replay("真实赠品与别名验收映射一致","gift",lambda p,e,o:None,"PASS")
replay("构造赠品数量错误检出","gift",lambda p,e,o:e.expected_gifts[0].update(quantity=2),"FAIL")
replay("构造错赠品ID检出","gift",lambda p,e,o:e.expected_gifts[0].update(gift_id="999999999999"),"FAIL")
def exhaust(p,e,o):
    for c in o["data"]["coupons"]:c["claimed"]=c["total"]
replay("构造券耗尽检出","stock",exhaust,"FAIL")
replay("页面缺指定价格口径不通过","price",lambda p,e,o:None,"UNKNOWN")

response=client.get(f"/runs/{run['id']}/evidence-package");response.raise_for_status()
(root/"live-evidence-verified.zip").write_bytes(response.content)
z=zipfile.ZipFile(io.BytesIO(response.content));manifest=json.loads(z.read("manifest.json"))
assert all(hashlib.sha256(z.read(n)).hexdigest()==sha for n,sha in manifest["files"].items())
assert json.loads(z.read("run.json"))["report"]==run["report"]
assert client.delete(f"/runs/{run['id']}").status_code==405
assert client.post(f"/runs/{run['id']}/stop").json()["report"]==run["report"]
for name in ["run","plan"]:(root/f"live-{name}.json").write_text(json.dumps(run if name=="run" else doc,ensure_ascii=False,indent=2),encoding="utf8")

backup=sorted((root/"data/backups").iterdir())[-1]
restore=root/("verified-restore-"+backup.name)
if not restore.exists():shutil.copytree(backup,restore)
s=Store(restore,minimum_free=0);integrity=s.verify();refs=s.list("artifact")
for a in refs:s.read_object(a["id"])
s.db.close()
tamper=root/("tamper-test-"+uuid.uuid4().hex[:8])
if not tamper.exists():shutil.copytree(backup,tamper)
artifact=refs[0]["id"]
(tamper/"objects"/artifact).write_bytes(b"acceptance-only-corruption-of-a-copy")
s=Store(tamper,minimum_free=0)
try:
    s.read_object(artifact)
    raise AssertionError("证据篡改未检出")
except IntegrityError:pass
finally:s.db.close()
c=sqlite3.connect(tamper/"review.sqlite3")
for statement in ["update events set payload='{}' where seq=1","delete from events where seq=1"]:
    try:c.execute(statement);raise AssertionError("审计只追加触发器未阻止改写或删除")
    except sqlite3.IntegrityError:pass
# Only this expendable copy is damaged, simulating an administrator bypassing SQL guards.
c.execute("drop trigger no_event_update");c.execute("update events set payload='{}' where seq=1");c.commit();c.close()
try:
    s=Store(tamper,minimum_free=0)
    try:s.verify();raise AssertionError("审计篡改未检出")
    finally:s.db.close()
except IntegrityError:pass

originals={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in root.parents[1].glob("*.xlsx")}
assert originals==ctx["original_sha256"]
result={"at":datetime.now(timezone.utc).isoformat(),"real_run_id":run["id"],"real_counts":run["report"]["counts"],
        "real_conclusion":run["report"]["conclusion"],"replay_cases":checks,"evidence_package_hashes_verified":True,
        "restore_events":integrity["events"],"restore_artifacts":len(refs),"tampered_copy_detected":True,"sql_update_delete_blocked":True,
        "original_workbooks_unchanged":True,"audit_policy":"本机保存，应用内不可删；管理员仍可删除"}
(root/"evidence-acceptance.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
print(json.dumps({"ok":True,"real_counts":run["report"]["counts"],"replay_cases":len(checks),"restored_artifacts":len(refs),"originals_unchanged":True}))
