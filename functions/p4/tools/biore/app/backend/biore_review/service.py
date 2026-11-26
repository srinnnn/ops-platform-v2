from __future__ import annotations

import html
import io
import json
import os
import re
import threading
import time
import uuid
import zipfile
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse, parse_qsl, urlencode, urlunparse

from . import __version__
from .engine import evaluate, LABELS
from .importer import mapped_entries, official_gift_rows
from .models import PlanInput, MappingInput, Observation
from .collectors import MODULES, required_roles, refresh_summary
from .templates import suggest_reuse
from .coupon_receipts import ENDPOINT, validate_query_receipts
from .store import Store, now, canonical, digest, IntegrityError
from .workbook import read_xlsx, preview
from .gift_exports import validate_batch
from .oms_gifts import validate_oms, entry_rules
from .gift_standards import extract_standards
from .seller_prices import validate_price
from .smart_import import import_options,propose_period,ZONE
from .audit_bundle import acknowledged, bundle_files

BOUNDARY = "本地验证版；Windows共用账号不识别自然人；本机无记录不证明未使用；仅覆盖所选范围及采集时点；不提供独立防篡改存证或责任归属结论。"


class ReviewService:
    def __init__(self, store: Store):
        self.store=store
        self.books={}
        self._gift_imports=set()

    def book(self, artifact):
        if artifact not in self.books:
            self.books[artifact]=read_xlsx(self.store.read_object(artifact))
        return self.books[artifact]

    def import_file(self, content, name):
        if not name.lower().endswith(".xlsx") or name.startswith("~$"):
            raise ValueError("请选择原始xlsx，不接受Excel锁文件")
        book=read_xlsx(content)
        sha=self.store.object(content,name,"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        self.books[sha]=book
        self.store.event("INPUT_IMPORTED",{"artifact_id":sha,"name":name})
        output=preview(book)
        mappings=self.store.list("mapping")
        for sheet in output["sheets"]:
            sheet['suggested_period']=propose_period(sheet['name'],datetime.now(ZONE))
            for block in sheet["blocks"]:
                block["reuse"]=suggest_reuse(block,mappings)
        return {"artifact_id":sha,**output,"smart_import":import_options(output)}

    def mapping(self, mapping: MappingInput, save=False):
        output=mapped_entries(self.book(mapping.artifact_id),mapping)
        from .import_preview import mapping_validation
        output['validation']=mapping_validation(output,mapping)
        if save:
            if mapping.wizard_checked and output['validation']['errors']:raise ValueError('；'.join(output['validation']['errors']))
            if not output["entries"]: raise ValueError("映射后没有有效记录")
            if output["excluded"]: raise ValueError("选定区域有未识别商品ID的行，请调整范围或补齐ID，不能静默排除")
            identifier=uuid.uuid4().hex
            output.update(id=identifier,created_at=now())
            self.store.put("mapping",identifier,output,"MAPPING_CONFIRMED")
        return output

    def plan(self, plan: PlanInput, *, identifier=None):
        if plan.collector_mode != "seller":
            raise ValueError("新计划仅支持同一个卖家账号；历史双账号计划只供查看，请重新确认清单")
        doc=plan.model_dump()
        for artifact in plan.artifact_ids: self.store.read_object(artifact)
        if plan.gift_channel_mode=='rules_separate_v2':
            expected=extract_standards({a:self.book(a) for a in plan.artifact_ids},plan.phase,plan.phase_start,plan.phase_end,plan.gift_rule_sources)
            if canonical(plan.gift_rule_standards)!=canonical(expected):raise ValueError('加赠标准与本期原文件不一致，请重新读取并确认规则。')
        elif plan.gift_rule_standards:raise ValueError('历史赠品模式不能追加新规则，请重新建立清单。')
        for entry in plan.entries:
            a=entry.source.get("artifact_id")
            if a and a not in plan.artifact_ids: raise ValueError("记录来源必须包含在冻结证据文件中")
            for supplement in entry.source.get("supplementary",[]):
                if supplement.get("artifact_id") not in plan.artifact_ids or supplement.get("mapping_id") not in plan.auxiliary_mapping_ids:
                    raise ValueError("补充标准来源必须包含在冻结文件及映射中")
        if plan.mapping_id:
            mapping=self.store.get("mapping",plan.mapping_id)
            if mapping["mapping"]["artifact_id"] not in plan.artifact_ids: raise ValueError("映射来源文件不一致")
            primary_ids={e['id'] for e in mapping['entries']}
            saved={e['id']:e for e in mapping['entries']}
            for auxiliary_id in plan.auxiliary_mapping_ids:
                auxiliary=self.store.get('mapping',auxiliary_id)
                if auxiliary['mapping']['artifact_id'] not in plan.artifact_ids:raise ValueError('补充商品来源文件不一致')
                for e in auxiliary['entries']:
                    if e['id'] in saved:raise ValueError('补充映射记录重复')
                    saved[e['id']]=e
            for entry in plan.entries:
                original=saved.get(entry.id)
                if original is None:raise ValueError('冻结记录不属于已确认映射，请重新导入生成清单')
                keys=['item_id','sku_id','quantity','activity_price','target_price','discounts']
                if not plan.auxiliary_mapping_ids or entry.id not in primary_ids:keys+=['expected_coupons','expected_gifts','expected_gift_names']
                if any(entry.model_dump()[key]!=original[key] for key in keys):
                    raise ValueError('冻结字段与已确认映射不一致，请刷新清单后重新确认，不能覆盖表格标准')
                if any(entry.source.get(k)!=original['source'].get(k) for k in ['artifact_id','sheet','row','cells','reader_version','standard_absences']):
                    raise ValueError('冻结记录来源与已确认映射不一致')
        for auxiliary_id in plan.auxiliary_mapping_ids:
            mapping=self.store.get("mapping",auxiliary_id)
            if mapping["mapping"]["artifact_id"] not in plan.artifact_ids:
                raise ValueError("补充标准映射来源文件不一致")
        identifier=identifier or uuid.uuid4().hex
        doc.update(id=identifier,created_at=now(),plan_sha256=digest(canonical(doc).encode()),
                   engine_version=__version__,boundary=BOUNDARY)
        self.store.put("plan",identifier,doc,"PLAN_SCOPE_AND_RULES_CONFIRMED")
        return doc

    def plan_model(self, identifier):
        doc=self.store.get("plan",identifier)
        return PlanInput.model_validate({k:v for k,v in doc.items() if k in PlanInput.model_fields})

    def start(self, plan_id, parent_run_id=None, monitor_id=None, auto_collect=False, module_scope=None, stock_snapshot=False, price_snapshot=False, *, identifier=None):
        self.store.verify()
        plan=self.store.get("plan",plan_id)
        if plan.get("collector_mode") != "seller":
            raise ValueError("历史账号模式不能继续执行，请建立同一个卖家账号的新计划；历史报告和证据保留")
        if plan.get('mapping_id') and any(e.get('source',{}).get('reader_version')!='saved_standards_v3' for e in plan['entries']):
            raise ValueError('此历史清单采用旧字段读取逻辑，请重新导入机制表生成新计划；旧报告保留供追溯')
        scope=module_scope or plan["modules"]
        if stock_snapshot:
            if "stock" not in plan["modules"]:
                raise ValueError("所选计划未确认券量规则，请先确认券量预警线")
            scope=["stock"]
            auto_collect=True
        if price_snapshot:
            if 'price' not in plan['modules'] or plan.get('price_source')!='seller_common':
                raise ValueError('请先冻结已确认后台普惠口径的价格计划')
            scope=['price'];auto_collect=True
        if not scope or not set(scope)<=set(plan["modules"]) or len(scope)!=len(set(scope)):
            raise ValueError("本轮监测范围必须是冻结计划的明确子集")
        if any(r["status"]=="RUNNING" or r.get("finalization",{}).get("stage") not in {None,"complete"} for r in self.store.list("run")):
            raise ValueError("已有运行任务，请等待、结束或停止，防止重叠采集")
        identifier=identifier or uuid.uuid4().hex
        doc={"id":identifier,"plan_id":plan_id,"plan_sha256":plan["plan_sha256"],"status":"RUNNING",
             "started_at":now(),"heartbeat_at":None,"connection":"WAITING","observations":[],
             "connection_gaps":[],
             "auto_collection":"QUEUED" if auto_collect and set(scope) & {"coupon","stock","price","gift"} else "NOT_REQUESTED",
             "report":None,"sequence":0,"parent_run_id":parent_run_id,"monitor_id":monitor_id,
             "engine_version":__version__,"collector_version":None,"boundary":BOUNDARY,"coupon_protocol":"query_receipts_v1"}
        doc['price_source']=plan.get('price_source','page')
        if module_scope or stock_snapshot or price_snapshot:
            doc["module_scope"]=scope
        if stock_snapshot:
            doc["check_mode"]="stock_snapshot"
        if price_snapshot:doc['check_mode']='seller_price_snapshot'
        if auto_collect and plan.get('price_source')=='seller_common':doc['finish_when_collected']=True
        if monitor_id or stock_snapshot or doc.get('finish_when_collected'):
            # Bound a stalled round, including cases requiring a fresh gift export.
            timeout=max(180,min(1200,len({e['item_id'] for e in plan['entries']})*30+len(plan['entries'])*15))
            doc["deadline_at"]=(datetime.now(timezone.utc)+timedelta(seconds=timeout)).isoformat()
        if plan.get("collector_mode")=="separate":
            doc["collectors"]={role:{"connection":"WAITING","heartbeat_at":None,
                "auto_collection":"QUEUED" if auto_collect else "NOT_REQUESTED"} for role in required_roles(plan)}
        self.store.put("run",identifier,doc,"RUN_REQUEST_ACCEPTED",identifier)
        return doc

    def auto_state(self, run_id, state, error=None, collector=None, login_tab_id=None, login_source="merchant"):
        with self.store.lock:
            run=self.store.get("run",run_id)
            channel=run["collectors"][collector["scope"]] if collector and "collectors" in run else run
            if run["status"]!="RUNNING" or channel.get("auto_collection") not in {"QUEUED","RUNNING","WAITING_LOGIN"}:
                raise ValueError("任务未等待自动采集或已经结束")
            if state not in {"RUNNING","COMPLETED","FAILED","WAITING_LOGIN"}: raise ValueError("自动采集状态无效")
            if state=='WAITING_LOGIN':
                if login_source not in {'merchant','oms'}:raise ValueError('登录渠道无效')
                if type(login_tab_id) is not int or login_tab_id<0:raise ValueError('登录等待缺少浏览器标签')
                if channel.get('auto_collection')!='WAITING_LOGIN':
                    channel['login_wait']={'since':now(),'tab_id':login_tab_id,'source':login_source,'message':'卖家后台需要登录，请在Chrome完成登录；助手会自动继续剩余任务。'}
                    aid=uuid.uuid4().hex
                    self.store.put('alert',aid,{'id':aid,'run_id':run_id,'state':'QUEUED','attempts':0,'title':'碧柔复查：请登录'+('OMS' if login_source=='oms' else '卖家后台'),'message':'请在Chrome对应渠道标签完成登录，助手会自动接着核验。已采集结果保留。','created_at':now()},'ALERT_QUEUED',run_id)
                else:
                    channel['login_wait']['tab_id']=login_tab_id
                    channel['login_wait']['source']=login_source
            elif channel.get('login_wait'):
                waited=datetime.now(timezone.utc)-datetime.fromisoformat(channel['login_wait']['since'])
                if run.get('deadline_at'):run['deadline_at']=(datetime.fromisoformat(run['deadline_at'])+waited).isoformat()
                channel.pop('login_wait',None)
                channel.pop('auto_error',None)
            if state=="COMPLETED":
                plan=self.plan_model(run["plan_id"])
                expected={(e.id,m) for e in plan.entries for m in run.get("module_scope",plan.modules) if m in {"price","coupon","stock","gift"}}
                if collector: expected={(e,m) for e,m in expected if m in MODULES[collector["scope"]]}
                received={(o["entry_id"],o["module"]) for o in run["observations"]}
                if not expected<=received: raise ValueError("自动采集尚有未提交的对象，不能记录完成")
            channel["auto_collection"]=state
            if error: channel["auto_error"]=str(error)[:1000]
            if "collectors" in run: refresh_summary(run)
            self.store.put("run",run_id,run,"AUTO_COLLECTION_"+state,run_id,detail={"collector_scope":collector["scope"] if collector else "ui"})
            return {"state":state,"meaning":"采集尝试完成不代表核验通过，须查看逐项报告"}

    def heartbeat(self, run_id, version, installation_id, collector=None):
        with self.store.lock:
            doc=self.store.get("run",run_id)
            if doc["status"]!="RUNNING": raise ValueError("任务已结束")
            channel=doc["collectors"][collector["scope"]] if collector and "collectors" in doc else doc
            if channel.get("installation_id") and channel["installation_id"]!=installation_id:
                raise ValueError("不允许不同扩展安装同时写同一任务")
            if collector and channel.get("pair_id") not in {None,collector["id"]}:
                raise ValueError("同一角色已由其他配对接管；请新建一轮复查")
            scope=collector["scope"] if collector else "combined"
            for gap in doc["connection_gaps"]:
                if gap.get("collector_scope","combined")==scope and not gap.get("recovered_at"):gap["recovered_at"]=now()
            channel.update(heartbeat_at=now(),connection="CONNECTED",collector_version=version,installation_id=installation_id)
            if collector: channel["pair_id"]=collector["id"]
            if "collectors" in doc: refresh_summary(doc)
            self.store.put("run",run_id,doc,"COLLECTOR_HEARTBEAT",run_id)
            return {"sequence":doc["sequence"]}

    def observe(self, run_id, observation: Observation, collector=None):
        data=observation.model_dump()
        if collector:
            data["collector"]={k:collector[k] for k in ("id","scope","installation_id")}
        parsed=urlparse(data["source_url"])
        if parsed.scheme!="https" or parsed.hostname not in {"qn.taobao.com","myseller.taobao.com","detail.tmall.com","shell.mkt.taobao.com"}:
            raise ValueError("采集来源地址未获允许")
        data["source_url"]=urlunparse((parsed.scheme,parsed.netloc,parsed.path,"",urlencode([(k,v) for k,v in parse_qsl(parsed.query) if k in {"id","skuId","actId"}]),""))
        captured=datetime.fromisoformat(data["captured_at"])
        if captured.tzinfo is None or captured>datetime.now(timezone.utc)+timedelta(seconds=30):
            raise ValueError("采集时间必须包含时区，不能晚于接收时间")
        fingerprint=digest(canonical(data).encode())
        with self.store.transaction():
            seen=self.store.db.execute("SELECT * FROM received WHERE event_id=?",(observation.event_id,)).fetchone()
            if seen:
                if seen["hash"]!=fingerprint or seen["run_id"]!=run_id: raise ValueError("同一事件ID内容冲突")
                return {"duplicate":True,"sequence":seen["sequence"]}
            run=self.store.get("run",run_id)
            if run["status"]!="RUNNING": raise ValueError("任务已经结束，禁止追加或覆盖采集")
            plan=self.plan_model(run["plan_id"])
            if observation.complete and not observation.error and observation.module=='price' and plan.price_source=='seller_common':
                if data['source_url']!='https://shell.mkt.taobao.com/oneclick/getSkuList':raise ValueError('后台普惠价格来源地址不一致')
                bound=next((e for e in plan.entries if e.id==observation.entry_id),None)
                if not bound:raise ValueError('价格SKU不在冻结清单中')
                validate_price(data['data'],bound.item_id,data['captured_at'],started_at=run['started_at'])
            if observation.complete and not observation.error and observation.module in {"coupon","stock"} and run.get("coupon_protocol")=="query_receipts_v1":
                if data["source_url"]!=ENDPOINT:raise ValueError("本轮券采集须使用有回执的当前商品只读查询")
                validate_query_receipts(data["data"],data["captured_at"])
            if observation.module not in run.get("module_scope",plan.modules) or observation.entry_id not in {e.id for e in plan.entries}:
                raise ValueError("采集对象不在冻结任务范围内")
            if collector:
                # Both profiles can submit concurrently. Allocate the journal order in the
                # same transaction as evidence, keeping the sender's cursor for traceability.
                data["reported_sequence"]=observation.sequence
                data["sequence"]=run["sequence"]+1
            elif observation.sequence!=run["sequence"]+1: raise ValueError("事件序号有缺口或乱序，请先读取服务端进度")
            if any(o["entry_id"]==observation.entry_id and o["module"]==observation.module for o in run["observations"]):
                raise ValueError("同一运行中的观测不可覆盖，请创建复查任务")
            payload=canonical(data).encode()
            # File first, DB reference second. An interrupted write can leave an unreferenced object,
            # but a committed observation must never reference a missing object.
            sha=digest(payload)
            dest=self.store.root/"objects"/sha
            import os
            if not dest.exists():
                temporary=dest.with_suffix(".tmp")
                with temporary.open("wb") as f:
                    f.write(payload);f.flush();os.fsync(f.fileno())
                temporary.replace(dest)
            self.store._put("artifact",sha,{"id":sha,"name":f"observation-{observation.event_id}.json","size":len(payload),"media_type":"application/json"},"OBSERVATION_EVIDENCE_STORED",run_id)
            data.update(evidence_id=sha,received_at=now())
            run["observations"].append(data)
            if data['module']=='gift':
                run['gift_progress']={'phase':'matching','done':sum(o['module']=='gift' for o in run['observations']),'total':len(plan.entries)}
                run['collection_progress']={'stage':'gift','at':now()}
            run["sequence"]=data["sequence"]
            self.store.db.execute("INSERT INTO received VALUES(?,?,?,?)",(observation.event_id,run_id,data["sequence"],fingerprint))
            self.store._put("run",run_id,run,"OBSERVATION_RECEIVED",run_id,detail={k:data.get(k) for k in ['entry_id','module','complete','error','evidence_id']})
        return {"duplicate":False,"sequence":data["sequence"]}

    def finish(self, run_id, interrupted=False):
        with self.store.lock:
            run=self.store.get("run",run_id)
            if run["status"]!="RUNNING": return run
            self.store.verify()
            plan=self.plan_model(run["plan_id"])
            if run.get("module_scope"):
                plan=plan.model_copy(update={"modules":run["module_scope"]})
            for o in run["observations"]: self.store.read_object(o["evidence_id"])
            if run.get("gift_configuration_artifact"):self.store.read_object(run["gift_configuration_artifact"])
            books={a:self.book(a) for a in plan.artifact_ids} if "formula" in plan.modules else {}
            report=evaluate(plan,run["observations"],books,gift_configuration=run.get('gift_configuration'))
            if run["connection"]=="LOST" or run.get("connection_gaps") or (run.get("collectors") and run["connection"]!="CONNECTED"):
                report["conclusion"]="INCOMPLETE"
                report["connection_gap"]=True
            if interrupted:
                report["conclusion"]="INCOMPLETE"
                report["interrupted"]=True
            findings=[r for r in report["results"]+report.get('gift_rule_results',[]) if r["status"] in {"FAIL","UNKNOWN"}]
            ended=now()
            with self.store.transaction():
                for i,r in enumerate(findings):
                    finding_id=f"{run_id}-{i}"
                    r["finding_id"]=finding_id
                    self.store._put("finding",finding_id,{"id":finding_id,"run_id":run_id,"result":r,"actions":[]},"FINDING_CREATED",run_id,detail={k:r.get(k) for k in ['item_id','sku_id','module','status','reason','expected','actual']})
                run.update(status="INTERRUPTED" if interrupted else "COMPLETED",ended_at=ended,report=report,
                           finalization={"stage":"backup","done":0,"total":None,"at":now()})
                self.store._put("run",run_id,run,"RUN_FINISHED",run_id)
                if findings or report["conclusion"]=="INCOMPLETE":
                    signature=digest(canonical({"conclusion":report["conclusion"],"connection_gap":report.get("connection_gap",False),
                        "results":[{k:r.get(k) for k in ("entry_id","item_id","sku_id","module","status","reason")} for r in findings]}).encode())
                    monitor=self.store.get("monitor",run["monitor_id"]) if run.get("monitor_id") else None
                    alert_key=",".join(sorted(plan.modules))
                    previous=monitor.get("alert_signatures",{}).get(alert_key,{}) if monitor else {}
                    repeated=previous.get("signature")==signature
                    alert_id=uuid.uuid4().hex
                    in_report=run.get("check_mode") in {"stock_snapshot","seller_price_snapshot"}
                    self.store._put("alert",alert_id,{"id":alert_id,"run_id":run_id,"state":"IN_REPORT" if in_report else "SUPPRESSED" if repeated else "QUEUED",
                          "title":"碧柔复查：发现异常或核验缺口","message":f"异常{report['counts'].get('FAIL',0)}，无法判断{report['counts'].get('UNKNOWN',0)}；请打开报告。",
                          "created_at":ended,"attempts":0,"signature":signature,"duplicate_of":previous.get("alert_id") if repeated else None},"ALERT_RECORDED_IN_REPORT" if in_report else "ALERT_REPEAT_RECORDED" if repeated else "ALERT_QUEUED",run_id)
                    if monitor:
                        monitor.setdefault("alert_signatures",{})[alert_key]={"signature":signature,"alert_id":previous.get("alert_id") if repeated else alert_id}
                        self.store._put("monitor",monitor["id"],monitor,"MONITOR_RESULT_RECORDED",run_id)
                elif run.get("monitor_id"):
                    monitor=self.store.get("monitor",run["monitor_id"])
                    alert_key=",".join(sorted(plan.modules))
                    if monitor.get("alert_signatures",{}).get(alert_key):
                        aid=uuid.uuid4().hex
                        self.store._put("alert",aid,{"id":aid,"run_id":run_id,"state":"QUEUED","attempts":0,"created_at":ended,
                            "title":"碧柔复查：本轮范围已恢复","message":"本轮所选范围未发现原缺口或异常，请查看报告；不代表未选模块通过。"},"ALERT_RECOVERY_QUEUED",run_id)
                        monitor["alert_signatures"].pop(alert_key)
                        self.store._put("monitor",monitor["id"],monitor,"MONITOR_SCOPE_RECOVERED",run_id)
        return self.complete_backup(run)

    def complete_backup(self,run):
        run_id=run['id']
        last_update=0.
        def progress(done,total):
            nonlocal last_update
            current=time.monotonic()
            if done not in {0,total} and current-last_update<.5:return
            last_update=current
            run['finalization']={'stage':'backup','done':done,'total':total,'at':now()}
            self.store.put('run',run_id,run,'FINALIZATION_PROGRESS',run_id)
        try:
            self.store.backup(progress=progress)
            self.store.event("BACKUP_COMPLETED",{},run_id)
        except Exception as error:
            # Report must not appear healthy if post-run required backup fails.
            run["report"]["conclusion"]="INCOMPLETE"
            run["report"]["backup_error"]=str(error)
            self.store.put("run",run_id,run,"BACKUP_FAILED",run_id)
            aid=uuid.uuid4().hex
            self.store.put("alert",aid,{"id":aid,"run_id":run_id,"state":"QUEUED","attempts":0,
                "title":"碧柔复查：备份失败","message":"本次证据备份失败，结论已降为未完成。请打开报告。",
                "created_at":now()},"ALERT_QUEUED",run_id)
        run['finalization']={'stage':'complete','at':now()}
        run['ended_at']=now()
        self.store.put('run',run_id,run,'FINALIZATION_COMPLETED',run_id)
        try:
            self.save_audit(run_id)
        except Exception:
            run['finalization']={'stage':'backup','at':now()}
            self.store.put('run',run_id,run,'AUDIT_BUNDLE_SAVE_FAILED',run_id)
            raise
        return run

    def auto_gift_import(self, run_id, body, collector):
        with self.store.lock:
            if run_id in self._gift_imports:raise ValueError('本轮赠品正在入库，请等待完成')
            self._gift_imports.add(run_id)
        try:
            return self._import_gift_entries(run_id, body, collector)
        finally:
            with self.store.lock:self._gift_imports.discard(run_id)

    def record_oms(self,run_id,batch):
        with self.store.lock:
            run=self.store.get('run',run_id);plan=self.plan_model(run['plan_id'])
            if run['status']!='RUNNING' or plan.gift_channel_mode!='rules_separate_v2' or 'gift' not in run.get('module_scope',plan.modules):raise ValueError('本轮未执行新版赠品核对')
            activities=validate_oms(batch,plan,run)
            artifact=self.store.object(canonical(batch).encode(),'oms-gift-readonly-receipts.json','application/json')
            captured=max(r['received_at'] for r in batch['after_pages']+batch['after_details'])
            run['gift_configuration']={**entry_rules(activities),'captured_at':captured}
            run['gift_configuration_artifact']=artifact
            self.store.put('run',run_id,run,'OMS_CONFIGURATION_RECEIVED',run_id)
            return {'activities':len(activities)}

    def _import_gift_entries(self, run_id, body, collector):
        # Validate the entire batch before storing any complete gift observations.
        # This endpoint only accepts current seller export bytes, never paths or rules.
        with self.store.lock:
            run=self.store.get("run",run_id)
            plan=self.plan_model(run["plan_id"])
            if run["status"]!="RUNNING" or "gift" not in run.get("module_scope",plan.modules):
                raise ValueError("本轮未在执行赠品核验")
            if collector is None or collector["scope"]!="merchant":raise ValueError("自动赠品导出只允许本轮卖家采集器")
            batch=validate_batch(body,plan,run)
            oms=validate_oms(body.get('oms'),plan,run) if plan.gift_channel_mode in {'dual_separate','rules_separate_v2'} else None
            if plan.gift_channel_mode=='rules_separate_v2':
                run['gift_configuration']={**entry_rules(oms),'captured_at':body['captured_at']}
                self.store.put('run',run_id,run,'GIFT_CONFIGURATION_RECEIVED',run_id)
            evidence=[]
            for export in batch:
                artifact=self.store.object(export["content"],export["filename"],"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
                export["artifact_id"]=artifact
                evidence.append({"activity":export["activity"],"task":export["task"],"artifact_id":artifact})
            # Receipts contain allowlisted fields; the base64 payloads are excluded.
            receipt={"shop_name":body["shop_name"],"seller_session":body["seller_session"],"captured_at":body["captured_at"],
                     "pages":body["pages"],"after_pages":body["after_pages"],"exports":evidence}
            receipt_id=self.store.object(canonical(receipt).encode(),"seller-gift-export-receipts.json","application/json")
            oms_id=self.store.object(canonical(body['oms']).encode(),'oms-gift-readonly-receipts.json','application/json') if oms is not None else None
            self.store.event("SELLER_GIFT_EXPORT_BATCH_VALIDATED",{"receipt_artifact":receipt_id,"activities":len(batch),"collector_installation":collector["installation_id"]},run_id)
        imported=0
        for entry in plan.entries:
            with self.store.lock:
                run=self.store.get("run",run_id)
                if run["status"]!="RUNNING":raise ValueError("本轮已结束，停止赠品入库")
                if any(o["entry_id"]==entry.id and o["module"]=="gift" for o in run["observations"]):continue
                gifts={};titles={};windows=[];matched_rows=[];related_skus=set()
                for export in batch:
                    related_skus.update(r['sku_id'] for r in export['rows'] if r['item_id']==entry.item_id and r['sku_id']!=entry.sku_id)
                    match=[r for r in export["rows"] if r["item_id"]==entry.item_id and r["sku_id"]==entry.sku_id]
                    if not match:continue
                    matched_rows.append({'activity_id':export['activity']['activity_id'],'artifact_id':export['artifact_id'],'source_cell':match[0]['source_cell']})
                    windows.append(export["activity"])
                    for gift in match[0]["gifts"]:
                        key=(gift["gift_id"],str(gift.get("gift_sku_id","0")))
                        gifts[key]=gifts.get(key,0)+gift["quantity"]
                        titles.setdefault(key,set()).add(gift.get('title',''))
                partial=any(datetime.fromisoformat(w["start"])>datetime.fromisoformat(plan.phase_start) or datetime.fromisoformat(w["end"])<datetime.fromisoformat(plan.phase_end) for w in windows)
                self.observe(run_id,Observation(event_id=uuid.uuid4().hex,sequence=run["sequence"]+1,entry_id=entry.id,module="gift",
                    captured_at=body["captured_at"],source_url="https://shell.mkt.taobao.com/unified/itemFreeGift/getActivities",shop_name=plan.shop_name,
                    complete=not partial,provenance="official_export",error="关联赠品活动仅覆盖部分阶段，暂不合并跨窗口规则" if partial else None,
                    data={"item_id":entry.item_id,"sku_id":entry.sku_id,"gifts":[{"gift_id":key[0],"gift_sku_id":key[1],"quantity":quantity,"title":next(iter(titles[key])) if len(titles[key])==1 else None} for key,quantity in sorted(gifts.items())],
                          "activity_type":"item_sku_gift","scope_complete":not partial,"activity_start":plan.phase_start,"activity_end":plan.phase_end,
                          "activity_windows":windows,"scope_basis":"seller_global_activity_exports_v1","matched_rows":matched_rows,"related_sku_ids":sorted(related_skus),"activity_count":len(batch),"export_rows":sum(len(e['rows']) for e in batch),"export_artifacts":[e["artifact_id"] for e in batch]+([oms_id] if oms_id else []),"receipt_artifact":receipt_id,
                          **({'oms':{**entry_rules(oms,entry),**({'historical_name_matches':[{'activity_code':a['spDocNo'],'start':min(t['tsStartTime'] for t in a['spInfoTimeSlotList']),'end':max(t['tsEndTime'] for t in a['spInfoTimeSlotList'])} for page in body['oms']['pages'] for a in page['data']['activities'] if any(g['name'] in a['spName'] for g in entry.expected_gift_names or []) and a['id'] not in {x['id'] for x in oms}]} if plan.gift_channel_mode=='rules_separate_v2' else {})},'oms_receipt_artifact':oms_id} if oms is not None else {})}),collector)
                imported+=1
            # Give waiting status/heartbeat threads a turn between durable entries.
            # A tight RLock release/reacquire loop can otherwise starve readers.
            time.sleep(.005)
        return {"imported_entries":imported,"activities":len(batch),"export_rows":sum(len(e["rows"]) for e in batch)}

    def gift_import(self, run_id, artifact, activity_start, activity_end, confirmed_shop, exported_at, scope_confirmed=False):
        run=self.store.get("run",run_id)
        if run["status"]!="RUNNING": raise ValueError("任务已结束")
        plan=self.plan_model(run["plan_id"])
        if "gift" not in plan.modules: raise ValueError("本次未选赠品核验")
        if confirmed_shop!=plan.shop_name: raise ValueError("导出来源店铺确认不一致")
        if not scope_confirmed: raise ValueError("须确认已提供本期商品买赠的全部关联活动导出；其他赠品玩法仍不在范围内")
        exported=datetime.fromisoformat(exported_at)
        if exported.tzinfo is None or exported>datetime.now(timezone.utc)+timedelta(seconds=30):
            raise ValueError("须填写真实导出时间，不能使用当前导入时间代替")
        filename=self.store.get("artifact",artifact)["name"]
        stamp=re.search(r"_(\d{12})\.xlsx$",filename,re.IGNORECASE)
        if not stamp:
            raise ValueError("官方赠品导出文件名须保留原始时间戳，不能用无时间来源的文件出具完整结论")
        filename_time=datetime.strptime(stamp.group(1),"%Y%m%d%H%M").replace(tzinfo=timezone(timedelta(hours=8)))
        if abs((exported-filename_time).total_seconds())>120:
            raise ValueError("填写的导出时间与官方文件名时间不一致")
        start,end=datetime.fromisoformat(activity_start),datetime.fromisoformat(activity_end)
        if start.tzinfo is None or end.tzinfo is None or start>datetime.fromisoformat(plan.phase_start) or end<datetime.fromisoformat(plan.phase_end):
            raise ValueError("导出活动时间必须覆盖本期阶段，且包含时区")
        rows=official_gift_rows(self.book(artifact))
        self.store.event("OFFICIAL_EXPORT_SOURCE_CONFIRMED",{"artifact_id":artifact,"shop_name":confirmed_shop,
                         "activity_start":activity_start,"activity_end":activity_end,"exported_at":exported_at,
                         "filename_time":filename_time.isoformat(),"scope_confirmed":scope_confirmed,
                         "identity_basis":"Windows账号人工确认导出来源和范围，非自动店铺认证"},run_id)
        for entry in plan.entries:
            match=[r for r in rows if r["item_id"]==entry.item_id and r["sku_id"]==entry.sku_id]
            run=self.store.get("run",run_id)
            if any(o["entry_id"]==entry.id and o["module"]=="gift" for o in run["observations"]): continue
            self.observe(run_id,Observation(event_id=uuid.uuid4().hex,sequence=run["sequence"]+1,entry_id=entry.id,module="gift",
                captured_at=exported_at,source_url="https://qn.taobao.com/home.htm/starb/nebula/mkt-tools/mkt-tools-gift/home",
                shop_name=confirmed_shop,complete=True,provenance="official_export",data={"item_id":entry.item_id,"sku_id":entry.sku_id,
                "gifts":match[0]["gifts"] if match else [],"activity_type":"item_sku_gift","scope_complete":True,
                "export_artifact":artifact,"activity_start":activity_start,"activity_end":activity_end}))
        return {"imported_rows":len(rows)}

    def action(self, finding_id, action, note=''):
        if action != 'ACKNOWLEDGED':
            raise ValueError('仅支持确认已悉知，无需填写处理说明')
        finding = self.store.get('finding', finding_id)
        self.acknowledge(finding['run_id'], [finding_id])
        return self.store.get('finding', finding_id)

    def acknowledge(self, run_id, identifiers, confirm_all=False):
        if not isinstance(identifiers, list) or not identifiers or any(not isinstance(i, str) for i in identifiers):
            raise ValueError('请选择需要确认悉知的项目')
        if len(identifiers) > 1 and confirm_all is not True:
            raise ValueError('批量悉知必须二次确认已经全部悉知')
        with self.store.transaction():
            self.store.get('run', run_id)
            findings = [self.store.get('finding', i) for i in dict.fromkeys(identifiers)]
            if any(f['run_id'] != run_id for f in findings):
                raise ValueError('不能确认其他核验批次的项目')
            batch_id = uuid.uuid4().hex
            at = now(); changed = []
            for f in findings:
                if acknowledged(f): continue
                action = {'action':'ACKNOWLEDGED', 'at':at, 'actor':self.store.actor,
                          'batch_id':batch_id, 'mode':'all' if confirm_all else 'single'}
                f['actions'].append(action)
                self.store._put('finding', f['id'], f, 'FINDING_ACKNOWLEDGED', run_id,
                                detail={'confirmation':action, 'finding_id':f['id']})
                changed.append(f['id'])
            if changed:
                self.store._event('FINDINGS_ACKNOWLEDGED', {'finding_ids':changed,
                                  'batch_id':batch_id, 'second_confirmation':confirm_all is True}, run_id)
        # Retrying after an I/O failure repairs the derived audit without duplicating acknowledgement.
        self.save_audit(run_id)
        return {'acknowledged_ids':changed}

    def audit_artifacts(self, run, plan):
        artifacts=set(plan['artifact_ids'])
        if run.get('gift_configuration_artifact'): artifacts.add(run['gift_configuration_artifact'])
        for o in run.get('observations', []):
            artifacts.add(o['evidence_id'])
            artifacts.update(o['data'].get('export_artifacts', []))
            for key in ['export_artifact', 'receipt_artifact']:
                if o['data'].get(key): artifacts.add(o['data'][key])
        return artifacts

    def save_audit(self, run_id):
        with self.store.lock:
            run=self.store.get('run', run_id); plan=self.store.get('plan', run['plan_id'])
            findings=[f for f in self.store.list('finding') if f['run_id']==run_id]
            artifacts=self.audit_artifacts(run, plan)
            files=bundle_files(self.store, run, plan, findings, artifacts)
            files.update({'run.json':canonical(run).encode(), 'plan.json':canonical(plan).encode(),
                          'findings.json':canonical(findings).encode()})
            target=self.store.root / 'audits' / run_id
            (target / 'objects').mkdir(parents=True, exist_ok=True)
            for a in artifacts:
                content=self.store.read_object(a)
                dest=target / 'objects' / a
                if not dest.exists() or digest(dest.read_bytes()) != a:
                    temp=dest.with_suffix('.tmp');temp.write_bytes(content);temp.replace(dest)
            for name, content in files.items():
                dest=target / name;temp=dest.with_suffix('.tmp');temp.write_bytes(content);temp.replace(dest)
            manifest={'format':'biore-business-audit-1', 'files':{n:digest(b) for n,b in files.items()},
                      'objects':sorted(artifacts), 'notice':'悉知不代表处理或修复；历史处理记录保留。'}
            temp=target / 'manifest.tmp';temp.write_text(canonical(manifest),encoding='utf-8');temp.replace(target / 'manifest.json')

    def package(self,run_id,*,archive_plan_id=None):
        with self.store.lock:
            return self._package(run_id,archive_plan_id=archive_plan_id)

    def _package(self,run_id,*,archive_plan_id=None):
        run=self.store.get("run",run_id)
        if archive_plan_id is not None and run['plan_id']!=archive_plan_id:
            raise KeyError(run_id)
        if archive_plan_id is not None and run.get('finalization',{}).get('stage')!='complete':
            raise ValueError("审计材料尚未完成")
        self.store.event("EVIDENCE_EXPORT_REQUESTED",{},run_id)
        integrity=self.store.verify()
        if run["status"]=="RUNNING": raise ValueError("任务未结束，请先完成或停止")
        self.save_audit(run_id)
        plan=self.store.get("plan",run["plan_id"])
        artifacts=set(plan["artifact_ids"])
        if run.get('gift_configuration_artifact'):artifacts.add(run['gift_configuration_artifact'])
        for o in run["observations"]:
            artifacts.add(o["evidence_id"])
            if o["data"].get("export_artifact"):artifacts.add(o["data"]["export_artifact"])
            artifacts.update(o["data"].get("export_artifacts",[]))
            if o["data"].get("receipt_artifact"):artifacts.add(o["data"]["receipt_artifact"])
        files={"run.json":canonical(run).encode(),"plan.json":canonical(plan).encode(),
               "timeline.json":canonical(self.store.events(run_id)).encode(),
               "findings.json":canonical([f for f in self.store.list("finding") if f["run_id"]==run_id]).encode(),
               "alerts.json":canonical([a for a in self.store.list("alert") if a.get("run_id")==run_id]).encode()}
        if archive_plan_id is None:
            files["journal.json"]=canonical(self.store.events()).encode()
        files.update(bundle_files(self.store,run,plan,[f for f in self.store.list('finding') if f['run_id']==run_id],artifacts))
        for a in artifacts: files["objects/"+a]=self.store.read_object(a)
        from .gift_presentation import present_run
        run,_=present_run(run,plan)
        def reason_html(r):
            esc=lambda x:html.escape(str(x if x is not None else ''))
            summary=esc(r.get('display_reason',r['reason']))
            if not r.get('display_details'):return summary
            details=''.join('<p>'+esc(x['label'])+'：'+esc(x['value'])+'</p>' for x in r['display_details'])
            comparisons=''.join('<p>'+esc(c['field'])+'：表里 '+esc(c['expected'])+'；后台 '+esc(c['actual'])+'</p>' for c in r.get('comparisons',[]) if 'field' in c)
            return summary+'<details><summary>查看依据和处理建议</summary><p>建议：'+esc(r.get('display_action'))+'</p>'+details+comparisons+'</details>'
        rows="".join(f"<tr><td>{html.escape(r['item_id'])}</td><td>{html.escape(r['sku_id'] or '')}</td><td>{LABELS[r['module']]}</td><td>{html.escape(r.get('display_status',r['status']))}</td><td>{reason_html(r)}</td></tr>" for r in (run.get("report") or {}).get("results",[]))
        gift_rows=[]
        for r in (run.get('report') or {}).get('results',[]):
            if r['module']!='gift' or not r.get('channels'):continue
            esc=lambda x:html.escape(str(x if x is not None else ''))
            q=r['channels']['qianniu'];o=r['channels']['oms']
            activities=[]
            for a in o.get('activities',[]):
                gifts='<br>'.join('门槛金额字段：'+esc(rule.get('threshold'))+' 元；'+esc(rule.get('assessment'))+'<br>'+'；'.join(esc(g.get('title'))+'（OMS '+esc(g.get('code'))+'；每单数量字段 '+esc(g.get('quantity_per_order'))+'；'+('多种候选，不能视为全部赠送' if g.get('alternatives',0)>1 else '单项候选')+'）' for g in rule['gifts']) for rule in a['rules'])
                times='；'.join(esc(t['tsStartTime'])+' 至 '+esc(t['tsEndTime']) for t in a['time_windows'])
                activities.append(esc(a['activity_code'])+' '+esc(a['status_label'])+' '+esc(a['name'])+'<br>'+times+'<br>'+gifts+'<br>买家备注：'+esc(a.get('buyer_memo')))
            q_label='与表里一致' if q['status']=='PASS' else '数据未核实' if q['status']=='UNKNOWN' else '没找到本规格的赠品' if q.get('actual')==[] and r.get('expected') else '与表里要求不同'
            gift_rows.append('<tr><td>'+esc(r['item_id'])+' / '+esc(r['sku_id'])+'</td><td>'+q_label+'<details><summary>查看千牛查询依据</summary>'+esc(q['reason'])+'</details></td><td><details><summary>查看OMS活动依据</summary>'+'<hr>'.join(activities)+'</details></td><td>'+reason_html(r)+'</td></tr>')
        gift_html=('<h2>赠品双渠道配置</h2><p>千牛与OMS分别展示；候选规则未确认条件，不合并赠品数量，不证明最终履约。</p><table><tr><th>商品 / SKU</th><th>千牛核对</th><th>OMS候选活动</th><th>结论说明</th></tr>'+''.join(gift_rows)+'</table>') if gift_rows else ''
        if run.get('report',{}).get('gift_rule_results'):
            extra_rows=[]
            for r in run['report']['gift_rule_results']:
                esc=lambda x:html.escape(str(x if x is not None else ''))
                source='；'.join(esc(x['sheet'])+'!'+esc(x['cell'])+'：'+esc(x['raw']) for x in r.get('standard',{}).get('source',[]))
                comparison='<br>'.join(esc(c['field'])+'：标准 '+esc(c['expected'])+'；后台 '+esc(c['actual']) for c in r.get('comparisons',[]))
                extra_rows.append('<tr><td><details><summary>查看表里原文</summary>'+source+'</details></td><td>'+esc(r.get('display_status',r['status']))+'</td><td>'+reason_html(r)+'</td><td>'+esc(r.get('display_action',r.get('required_action')))+'</td></tr>')
            gift_html+='<h2>订单加赠规则（独立核对）</h2><table><tr><th>标准及来源</th><th>结论</th><th>具体原因</th><th>处理方式</th></tr>'+''.join(extra_rows)+'</table>'
        price_html=''
        if run.get('price_source')=='seller_common':
            escape=lambda value:html.escape(str(value if value is not None else '—'))
            price_rows=[]
            for r in (run.get('report') or {}).get('results',[]):
                if r['module']!='price':continue
                entry=next(e for e in plan['entries'] if e['id']==r['entry_id'])
                discounts='；'.join(escape(d['title'])+' −'+escape(d['amount'])+' 元' for d in r.get('discounts',[])+r.get('extra_discounts',[]))
                price_rows.append(f"<tr><td>{escape(r['item_id'])}<br>{escape(r['sku_id'])}</td><td>{escape(r.get('expected',entry.get('target_price')))}{'<br>'+escape(entry['source']['saved_formula_values']['target_price'].get('note','按Excel保存值比较；公式依赖未核验')) if entry.get('source',{}).get('saved_formula_values',{}).get('target_price') else ''}</td><td>{escape(r.get('actual'))}</td><td>{escape(r.get('difference'))} / {escape(r.get('tolerance',plan.get('price_tolerance')))}</td><td>{escape(r['status'])}：{escape(r['reason'])}</td><td>{escape(r.get('captured_at'))}</td><td>一口价：{escape(r.get('origin_price'))}；活动价基数：{escape(r.get('activity_price'))}；{discounts}</td></tr>")
            price_html="<h2>当前普惠券后价与表格比较</h2><p>卖家后台普惠口径，不代表每个买家的个人结算价；仅覆盖一件该SKU。价格代表各行采集时点；活动价基数减去优惠明细得到后台普惠券后价。</p><table><tr><th>商品 / SKU</th><th>表格到手价（元）</th><th>后台普惠券后价（元）</th><th>差额 / 阈值（元）</th><th>结论</th><th>采集时间</th><th>优惠组成</th></tr>"+''.join(price_rows)+"</table>"
        files["report.html"]=(f"<!doctype html><meta charset='utf-8'><title>碧柔复查报告</title><style>body{{font:16px sans-serif;max-width:1400px;margin:40px auto}}td,th{{padding:10px;border-bottom:1px solid #ccc;text-align:left}}table{{border-collapse:collapse}}</style><h1>本次所选范围复查报告</h1><p>{html.escape(BOUNDARY)}</p><p>运行：{run_id}；结论：{html.escape((run.get('report') or {}).get('conclusion','INCOMPLETE'))}；时间：{run.get('ended_at','')}</p>{price_html}{gift_html}<table><tr><th>商品ID</th><th>SKU</th><th>模块</th><th>状态</th><th>说明</th></tr>{rows}</table>").encode()
        manifest={"format":"biore-evidence-1","integrity":integrity,"boundary":BOUNDARY,
                  "files":{n:digest(b) for n,b in files.items()}}
        files["manifest.json"]=canonical(manifest).encode()
        output=io.BytesIO()
        with zipfile.ZipFile(output,"w",zipfile.ZIP_DEFLATED) as z:
            for n,b in files.items(): z.writestr(n,b)
        return output.getvalue()

    def tick(self):
        current=datetime.now(timezone.utc)
        to_finish=[]
        for saved in self.store.list("run"):
            with self.store.lock:
                run=self.store.get("run",saved["id"])
                if run["status"]!="RUNNING": continue
                if run["id"] in self._gift_imports:continue
                scope=run.get("module_scope",self.store.get("plan",run["plan_id"])["modules"])
                if run.get("monitor_id") or run.get("check_mode")=="stock_snapshot" or run.get('finish_when_collected'):
                    expected={(e["id"],m) for e in self.store.get("plan",run["plan_id"])["entries"] for m in scope if m in {"price","coupon","stock","gift"}}
                    received={(o["entry_id"],o["module"]) for o in run["observations"]}
                    expired=run.get('auto_collection')!='WAITING_LOGIN' and current>=datetime.fromisoformat(run["deadline_at"])
                    finished=(run["auto_collection"] in {"COMPLETED","NOT_REQUESTED"} and expected<=received) or bool(expected) and expected<=received
                    if finished or run["auto_collection"]=="FAILED" or expired:
                        to_finish.append(run["id"])
                        continue
                if not set(scope)&{"coupon","stock","price"} and not run.get("heartbeat_at"):continue
                channels=run.get("collectors",{"merchant" if run.get("pair_id") else "combined":run})
                for scope,channel in channels.items():
                    then=datetime.fromisoformat(channel["heartbeat_at"] or run["started_at"])
                    if (current-then).total_seconds()<=90 or channel["connection"]=="LOST":continue
                    channel["connection"]="LOST"
                    run.setdefault("connection_gaps",[]).append({"collector_scope":scope,"detected_at":now(),"previous_heartbeat_at":channel["heartbeat_at"]})
                    if "collectors" in run:refresh_summary(run)
                    self.store.put("run",run["id"],run,"COLLECTOR_CONTACT_LOST",run["id"])
                    aid=uuid.uuid4().hex
                    self.store.put("alert",aid,{"id":aid,"run_id":run["id"],"state":"IN_REPORT" if run.get("check_mode")=="stock_snapshot" else "QUEUED","attempts":0,
                        "title":"碧柔复查：采集连接中断","message":f"{scope} 超过90秒没有心跳；原因未确定，不能证明人为关闭。","created_at":now()},"ALERT_QUEUED",run["id"])
        for identifier in to_finish:self.finish(identifier)
        for monitor in self.store.list("monitor"):
            if monitor["state"]!="ACTIVE": continue
            monitor["state"]="STOPPED"
            self.store.put("monitor",monitor["id"],monitor,"MONITOR_RETIRED_FOR_ON_DEMAND")
        self.deliver_alerts()

    def deliver_alerts(self):
        for alert in self.store.list("alert"):
            if alert["state"]!="QUEUED":
                continue
            if os.name!="nt":
                alert.update(state="UNAVAILABLE",attempts=alert.get("attempts",0)+1,
                             delivery_error="当前系统不支持 Windows 桌面提醒")
                self.store.put("alert",alert["id"],alert,"ALERT_DESKTOP_UNAVAILABLE",alert.get("run_id"))
                continue
            alert.update(state="ATTEMPTED",attempts=alert.get("attempts",0)+1,
                         attempted_at=now())
            self.store.put("alert",alert["id"],alert,"ALERT_DESKTOP_ATTEMPTED",alert.get("run_id"))
            def show(identifier=alert["id"]):
                try:
                    import ctypes
                    message=self.store.get("alert",identifier)
                    ctypes.windll.user32.MessageBoxW(None,message["message"],message["title"],0x30|0x40000)
                    message=self.store.get("alert",identifier)
                    message.update(state="DIALOG_DISMISSED",dialog_returned_at=now())
                    self.store.put("alert",identifier,message,"ALERT_DIALOG_RETURNED",message.get("run_id"))
                except Exception as error:
                    message=self.store.get("alert",identifier)
                    message.update(state="FAILED",delivery_error=str(error)[:500])
                    self.store.put("alert",identifier,message,"ALERT_DESKTOP_FAILED",message.get("run_id"))
            threading.Thread(target=show,daemon=True,name="desktop-alert").start()
