from __future__ import annotations

import asyncio
import hmac
import json
import secrets
import sys
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

from fastapi import FastAPI, Request, UploadFile, HTTPException, BackgroundTasks
from fastapi.responses import JSONResponse, Response, FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from pydantic import ValidationError

from . import __version__
from .models import MappingInput, PlanInput, Observation, ColumnPreviewInput
from .service import ReviewService, BOUNDARY
from .store import Store, IntegrityError, digest, now
from .collectors import SCOPES, MODULES, required_roles
from .workspace import progress_view, run_summary, EVENT_LABELS, TECHNICAL_EVENTS, LABELS as BUSINESS_LABELS

PORT=19112
ORIGIN=f"http://127.0.0.1:{PORT}"


def create_app(data_dir: Path, ui_token=None, background=True, minimum_free=1024**3, local_origin=ORIGIN):
    endpoint=urlparse(local_origin)
    if endpoint.scheme!="http" or endpoint.hostname!="127.0.0.1" or not endpoint.port or endpoint.username or endpoint.password or endpoint.path not in {"","/"} or endpoint.query or endpoint.fragment:
        raise ValueError("本地服务只允许明确的127.0.0.1 HTTP端口")
    local_origin=f"http://127.0.0.1:{endpoint.port}"
    store=Store(data_dir, minimum_free=minimum_free)
    service=ReviewService(store)
    token=ui_token or secrets.token_urlsafe(32)
    pairing={}
    attempts=[]

    @asynccontextmanager
    async def lifespan(app):
        store.event("SERVICE_STARTED",{"version":__version__,"boundary":BOUNDARY})
        for run in store.list("run"):
            if run["status"]=="RUNNING": service.finish(run["id"],interrupted=True)
            elif run.get('finalization',{}).get('stage') not in {None,'complete'}:service.complete_backup(run)
        async def timer():
            last_backup=time.monotonic()
            while True:
                await asyncio.sleep(5)
                try:
                    def maintenance():
                        nonlocal last_backup
                        service.tick()
                        if time.monotonic()-last_backup>=86400:
                            store.backup();store.event("DAILY_BACKUP_COMPLETED",{});last_backup=time.monotonic()
                        (data_dir/"heartbeat.json").write_text(json.dumps({"at":time.time(),"session":store.session}),encoding="utf-8")
                    work=asyncio.create_task(run_in_threadpool(maintenance))
                    try:await asyncio.shield(work)
                    except asyncio.CancelledError:
                        await work
                        raise
                except Exception as error:
                    app.state.runtime_error=str(error)
        task=asyncio.create_task(timer()) if background else None
        yield
        if task:
            task.cancel()
            try: await task
            except asyncio.CancelledError: pass
        store.event("SERVICE_STOPPED",{})
        store.db.close()

    app=FastAPI(title="碧柔复查本地验证版",version=__version__,lifespan=lifespan,docs_url=None,redoc_url=None)
    app.state.store=store
    app.state.service=service
    app.state.ui_token=token
    app.state.runtime_error=None
    app.state.request_shutdown=None
    app.state.shutdown_requested=False

    @app.middleware("http")
    async def security(request: Request, call_next):
        origin=request.headers.get("origin")
        local=origin==local_origin
        extension=bool(origin and origin.startswith("chrome-extension://") and len(origin.removeprefix("chrome-extension://"))==32)
        if request.headers.get("host") not in {endpoint.netloc,"testserver"}:
            return JSONResponse({"detail":"仅允许本机Host"},status_code=403)
        if origin and not local and not extension:
            return JSONResponse({"detail":"来源不允许"},status_code=403)
        if request.method=="OPTIONS":
            response=Response(status_code=204)
        elif request.url.path.startswith("/api/v1/") and request.url.path not in {"/api/v1/health","/api/v1/pair/redeem"}:
            supplied=request.headers.get("authorization","").removeprefix("Bearer ")
            role=None
            if hmac.compare_digest(supplied,token):
                role="ui"
            elif supplied:
                try:
                    paired=store.get("pair",digest(supplied.encode()))
                    # MV3 service-worker GET requests with host permissions omit Origin.
                    # The unguessable paired token still authenticates the collector. An
                    # explicitly different Origin remains forbidden, including browser CORS.
                    if origin in {None,paired["origin"]} and not paired.get("revoked"):
                        role="collector"
                        request.state.collector=paired
                    elif not paired.get("revoked"):
                        store.event("COLLECTOR_ORIGIN_REJECTED",{"actual_origin":origin,"expected_origin":paired["origin"],"path":request.url.path})
                except KeyError: pass
            if role is None:return JSONResponse({"detail":"需要本地访问令牌或已配对扩展"},status_code=401)
            if role=="collector" and not (request.url.path.startswith("/api/v1/collector/") or request.url.path=="/api/v1/health"):
                return JSONResponse({"detail":"采集令牌无权修改规则、确认异常或导出证据"},status_code=403)
            if app.state.shutdown_requested and request.method!="GET" and request.url.path!="/api/v1/shutdown":
                return JSONResponse({"detail":"程序正在退出，不能继续创建或修改任务"},status_code=409)
            request.state.role=role
            response=await call_next(request)
        else:
            response=await call_next(request)
        if origin and (local or extension):
            response.headers["Access-Control-Allow-Origin"]=origin
            response.headers["Access-Control-Allow-Headers"]="Authorization, Content-Type"
            response.headers["Access-Control-Allow-Methods"]="GET, POST, OPTIONS"
            response.headers["Vary"]="Origin"
        response.headers["X-Content-Type-Options"]="nosniff"
        response.headers["Referrer-Policy"]="no-referrer"
        response.headers['Cache-Control']='no-store, max-age=0'
        response.headers['X-Biore-Version']=__version__
        response.headers["Content-Security-Policy"]="default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"
        return response

    @app.exception_handler(KeyError)
    async def missing(request,error):return JSONResponse({"detail":"记录不存在"},status_code=404)

    @app.exception_handler(ValueError)
    async def invalid(request,error):return JSONResponse({"detail":str(error)},status_code=400)

    @app.exception_handler(IntegrityError)
    async def integrity_error(request,error):
        app.state.runtime_error=str(error)
        return JSONResponse({"detail":"完整性异常，禁止继续出具结论："+str(error)},status_code=503)

    @app.exception_handler(OSError)
    async def disk_error(request,error):
        app.state.runtime_error=str(error)
        return JSONResponse({"detail":"证据写入失败，未生成完整通过结论："+str(error)},status_code=503)

    @app.get("/api/v1/health")
    def health():return {"status":"degraded" if app.state.runtime_error else "ok","mode":"local_validation","version":__version__}

    @app.post("/api/v1/shutdown")
    def shutdown(request:Request,background:BackgroundTasks):
        if request.state.role!="ui":raise HTTPException(403,"仅允许本地界面请求退出")
        with store.lock:
            if any(r['status']=='RUNNING' or r.get('finalization',{}).get('stage') not in {None,'complete'} for r in store.list('run')) or any(m.get('state')=='ACTIVE' for m in store.list('monitor')):
                raise ValueError("仍有复查或巡检进行中，请先结束任务再退出程序")
            if app.state.request_shutdown is None:raise HTTPException(409,"当前启动方式未提供退出控制，请通过启动窗口退出")
            if not app.state.shutdown_requested:
                store.event('LOCAL_PROGRAM_EXIT_REQUESTED',{'version':__version__})
                app.state.shutdown_requested=True
                background.add_task(app.state.request_shutdown)
        return {'status':'exiting','message':'本地程序正在正常退出，可以关闭此页面'}

    @app.get("/api/v1/dashboard")
    def dashboard():
        return {"version":__version__,"identity":store.actor,"boundary":BOUNDARY,"plans":store.list("plan"),"runs":store.list("run"),
                "alerts":store.list("alert"),"monitors":store.list("monitor"),"mappings":store.list("mapping"),
                "pairs":[p for p in store.list("pair") if not p.get("revoked")],
                "runtime_error":app.state.runtime_error,"integrity":store.verify()}

    @app.post("/api/v1/import")
    async def upload(file:UploadFile):
        content=await file.read(100*1024**2+1)
        return service.import_file(content,file.filename or "input.xlsx")

    @app.get("/api/v1/p4-device-status")
    def device_status():
        current = datetime.now(timezone.utc)
        ready = any(not pair.get("revoked") and pair.get("scope") == "merchant"
                    and pair.get("collector_version") == __version__ and pair.get("last_seen_at")
                    and 0 <= (current - datetime.fromisoformat(pair["last_seen_at"])).total_seconds() < 90
                    for pair in store.list("pair"))
        return {"ready": ready, "version": __version__}

    @app.get('/api/v1/workspace')
    def workspace():
        plans=store.list('plan')
        return {'version':__version__,'identity':store.actor,'runtime_error':app.state.runtime_error,
                'plans':[{**{k:p.get(k) for k in ['id','title','phase','phase_start','phase_end','modules','collector_mode','created_at']},
                          'entry_count':len(p['entries']),'legacy':any(e.get('source',{}).get('reader_version')!='saved_standards_v3' for e in p['entries'])} for p in plans],
                'runs':[run_summary(r) for r in store.list('run')],
                'pairs':[p for p in store.list('pair') if not p.get('revoked')], 'alerts':store.list('alert')}

    @app.get('/api/v1/plans/{identifier}')
    def plan_get(identifier:str):return store.get('plan',identifier)

    @app.get('/api/v1/p4-standards/{plan_id}')
    def p4_standard(plan_id: str):
        from .store import canonical
        plan = service.plan_model(plan_id)
        for artifact in plan.artifact_ids: store.read_object(artifact)
        return {'local_standard_id': plan_id, 'standard_sha256': digest(canonical(plan.model_dump()).encode())}

    @app.get('/api/v1/p4-standards/{plan_id}/source-files')
    def p4_source_files(plan_id: str):
        standard = p4_standard(plan_id)
        plan = service.plan_model(plan_id)
        return {**standard, 'files': [store.get('artifact', oid) for oid in dict.fromkeys(plan.artifact_ids)]}

    @app.get('/api/v1/p4-standards/{plan_id}/source-files/{artifact_id}')
    def p4_source_file(plan_id: str, artifact_id: str):
        if artifact_id not in service.plan_model(plan_id).artifact_ids:
            raise KeyError(artifact_id)
        return Response(store.read_object(artifact_id), media_type='application/octet-stream')

    @app.post('/api/v1/gift-standards/preview')
    async def gift_standards_preview(request:Request):
        from .gift_standards import extract_standards,rule_sources
        body=await request.json()
        ids=body.get('artifact_ids',[])
        if not isinstance(ids,list) or not 1<=len(ids)<=20 or len(ids)!=len(set(ids)):raise ValueError('规则来源文件范围无效')
        def read():
            books={a:service.book(a) for a in ids}
            selected=rule_sources(books,body['phase'],body.get('sources'))
            return {'rules':extract_standards(books,body['phase'],body['phase_start'],body['phase_end'],selected),'source_sheets':selected}
        return await run_in_threadpool(read)

    @app.get('/api/v1/runs/{identifier}/status')
    def run_status(identifier:str):
        run=store.get('run',identifier)
        return {**run_summary(run),'progress':progress_view(run,store.get('plan',run['plan_id']))}

    @app.get('/api/v1/runs/{identifier}/audit')
    def audit_page(identifier:str,page:int=1,technical:bool=False,q:str=''):
        run=store.get('run',identifier)
        if page<1 or len(q)>200:raise ValueError('记录筛选无效')
        entries={e['id']:e for e in store.get('plan',run['plan_id'])['entries']}
        events=store.events(identifier)
        visible=[e for e in reversed(events) if technical or e['action'] not in TECHNICAL_EVENTS]
        enriched=[]
        for event in visible:
            data=event['data'];context={}
            entity=data.get('entity',{})
            result=data
            if entity.get('kind')=='finding':result=store.get('finding',entity['id'])['result']
            entry=entries.get(result.get('entry_id'),{})
            for key,label in [('item_id','商品ID'),('sku_id','SKU'),('module','核验内容'),('status','结果'),('reason','原因'),('complete','采集完整'),('error','采集错误'),('expected','表格标准'),('actual','后台结果'),('evidence_id','证据标识')]:
                value=result.get(key,entry.get(key))
                if value is not None:
                    context[label]=BUSINESS_LABELS.get(value,value) if key=='module' else {'PASS':'通过','FAIL':'异常','UNKNOWN':'待确认','NOT_APPLICABLE':'不适用'}.get(value,value) if key=='status' else value
            enriched.append({**event,'label':EVENT_LABELS.get(event['action'],'系统记录：'+event['action']),'context':context})
        visible=enriched
        if q:
            visible=[e for e in visible if q.casefold() in (e['label']+' '+json.dumps(e['data'],ensure_ascii=False)+' '+json.dumps(e['context'],ensure_ascii=False)).casefold()]
        return {'storage':{'root':str(store.root), 'database':str(store.root/'review.sqlite3'),
                           'bundle':str(store.root/'audits'/identifier),
                           'summary':str(store.root/'audits'/identifier/'audit-summary.csv')},
                'total':len(visible),'technical_count':sum(e['action'] in TECHNICAL_EVENTS for e in events),
                'page':page,'page_size':20,'events':visible[(page-1)*20:page*20]}

    @app.post("/api/v1/mappings/preview")
    def mapping_preview(body:MappingInput):return service.mapping(body)

    @app.post('/api/v1/mappings/column-samples')
    def mapping_samples(body:ColumnPreviewInput):
        from .import_preview import column_samples
        return column_samples(service.book(body.artifact_id),body)

    @app.post("/api/v1/mappings")
    def mapping_save(body:MappingInput):return service.mapping(body,save=True)

    @app.post("/api/v1/plans")
    def plan_create(body:PlanInput):return service.plan(body)

    @app.put("/api/v1/p4-web-tasks/{task_id}/run")
    async def start_web_task(task_id: str, request: Request):
        from .web_tasks import start_web_run
        body = await request.json()
        if not isinstance(body, dict) or set(body) != {"execution_id", "standard_sha256", "plan"}:
            raise ValueError("网页任务输入无效")
        return await run_in_threadpool(start_web_run, service, task_id, body["execution_id"],
                                       body["standard_sha256"], body["plan"])

    @app.get("/api/v1/p4-web-tasks/{task_id}/result")
    def web_task_result(task_id: str):
        with store.lock:
            binding = store.get("web_assignment", task_id)
            try:
                return store.get("web_result", task_id)
            except KeyError:
                pass
            run = store.get("run", binding["run_id"])
            if run["plan_id"] != binding["plan_id"] or run.get("finalization", {}).get("stage") != "complete":
                raise HTTPException(409, "复查证据尚未完成")
            # Freeze one report. Subsequent exports and acknowledgements append
            # audit events; they must not change an already submitted result.
            findings = [f for f in store.list("finding") if f["run_id"] == binding["run_id"]]
            result = {"run": run, "findings": findings}
            store.put("web_result", task_id, result, "WEB_RESULT_FROZEN")
            return result

    @app.get("/api/v1/p4-web-tasks/{task_id}/evidence-package")
    def web_task_package(task_id: str):
        with store.lock:
            binding = store.get("web_assignment", task_id)
            try:
                ref = store.get("web_package", task_id)
            except KeyError:
                package = service.package(binding["run_id"], archive_plan_id=binding["plan_id"])
                name = "biore-evidence-" + binding["run_id"] + ".zip"
                sha = store.object(package, name, "application/zip")
                ref = {"sha256": sha}
                store.put("web_package", task_id, ref, "WEB_PACKAGE_FROZEN")
            return Response(store.read_object(ref["sha256"]), media_type="application/zip")

    @app.post("/api/v1/runs")
    async def run_create(request:Request):
        body=await request.json()
        mode=body.get("check_mode")
        if mode not in {None,"stock_snapshot","seller_price_snapshot"}:raise ValueError("不支持的核查方式")
        return service.start(body["plan_id"],body.get("parent_run_id"),auto_collect=body.get("auto_collect") is True,stock_snapshot=mode=="stock_snapshot",price_snapshot=mode=='seller_price_snapshot')

    @app.get("/api/v1/runs/{identifier}")
    def run_get(identifier:str):
        from .gift_presentation import present_run
        saved=store.get("run",identifier)
        shown,findings=present_run(saved,store.get('plan',saved['plan_id']),[f for f in store.list('finding') if f['run_id']==identifier])
        return {"run":shown,"timeline":store.events(identifier),"findings":findings}

    @app.post("/api/v1/runs/{identifier}/finish")
    def finish(identifier:str):return service.finish(identifier)

    @app.post("/api/v1/runs/{identifier}/stop")
    def stop(identifier:str):
        store.event("USER_STOP_REQUESTED",{},identifier)
        return service.finish(identifier,interrupted=True)

    @app.post("/api/v1/runs/{identifier}/view")
    def viewed(identifier:str):
        store.get("run",identifier)
        store.event("REPORT_OPENED",{"meaning":"仅记录打开动作，不证明阅读理解"},identifier)
        return {"ok":True}

    @app.post("/api/v1/runs/{identifier}/gift-export")
    async def gift_export(identifier:str,request:Request):
        b=await request.json()
        return service.gift_import(identifier,b["artifact_id"],b["activity_start"],b["activity_end"],b["confirmed_shop"],b["exported_at"],b.get("scope_confirmed") is True)

    @app.get("/api/v1/runs/{identifier}/evidence-package")
    def package(identifier:str):
        return Response(service.package(identifier),media_type="application/zip",
                        headers={"Content-Disposition":f'attachment; filename="biore-evidence-{identifier}.zip"'})

    @app.get('/api/v1/p4-standards/{plan_id}/runs/{run_id}/evidence-package')
    def p4_package(plan_id: str, run_id: str):
        return Response(service.package(run_id, archive_plan_id=plan_id), media_type='application/zip')

    @app.post("/api/v1/findings/{identifier}/actions")
    async def action(identifier:str,request:Request):
        body=await request.json()
        return service.action(identifier,body["action"],body.get("note",""))

    @app.post('/api/v1/runs/{identifier}/acknowledgements')
    async def acknowledge(identifier:str,request:Request):
        body=await request.json()
        return service.acknowledge(identifier,body.get('finding_ids'),body.get('confirm_all') is True)

    @app.post("/api/v1/pair/code")
    async def pair_code(request:Request):
        body=await request.json() if await request.body() else {}
        scope=body.get("scope","merchant")
        if scope != "merchant":raise ValueError("仅连接同一个卖家账号，不支持买家或双账号配对")
        code=secrets.token_hex(4).upper()
        pairing.clear();pairing[code]={"expires":time.monotonic()+300,"scope":scope}
        store.event("PAIR_CODE_CREATED",{"expires_seconds":300,"scope":scope})
        return {"code":code,"expires_seconds":300,"scope":scope}

    @app.post("/api/v1/pair/revoke")
    async def revoke_pairs(request:Request):
        body=await request.json() if await request.body() else {}
        identifier=body.get("id")
        if identifier:store.get("pair",identifier)
        pairing.clear()
        for pair in store.list("pair"):
            if identifier and pair["id"]!=identifier:continue
            pair["revoked"]=True
            store.put("pair",pair["id"],pair,"EXTENSION_PAIR_REVOKED")
        return {"ok":True}

    @app.post("/api/v1/pair/redeem")
    async def redeem(request:Request):
        origin=request.headers.get("origin","")
        if not origin.startswith("chrome-extension://") or len(origin)!=51:
            raise HTTPException(403,"只允许扩展配对")
        recent=[t for t in attempts if time.monotonic()-t<60]
        attempts[:]=recent
        if len(attempts)>=10:raise HTTPException(429,"配对尝试过多，请稍后再试")
        attempts.append(time.monotonic())
        body=await request.json()
        invitation=pairing.pop(str(body.get("code","")).upper(),{})
        if invitation.get("expires",0)<time.monotonic():raise HTTPException(403,"配对码错误、过期或已使用")
        scope=invitation["scope"]
        installation=str(body.get("installation_id","")).strip()
        if scope!="combined" and not 8<=len(installation)<=100:
            raise ValueError("分角色配对需要新版扩展的安装标识")
        if installation and any(p.get("installation_id")==installation and p.get("scope","combined")!=scope and not p.get("revoked") for p in store.list("pair")):
            raise ValueError("此配置存在历史配对，请先撤销该配置的旧配对，再连接卖家账号")
        secret=secrets.token_urlsafe(32)
        identifier=digest(secret.encode())
        store.put("pair",identifier,{"id":identifier,"origin":origin,"at":now(),"revoked":False,"scope":scope,"installation_id":installation or None},"EXTENSION_PAIRED")
        return {"token":secret,"origin":local_origin,"version":__version__,"scope":scope}

    def authorized_collector(request, identifier, module=None, require_heartbeat=True):
        if request.state.role=="ui":return None
        paired=request.state.collector
        scope=paired.get("scope","combined")
        run=store.get("run",identifier)
        plan=store.get("plan",run["plan_id"])
        if scope not in required_roles(plan):raise HTTPException(403,"当前采集角色不属于本轮连接模式或检查范围")
        if module and module not in MODULES[scope]:raise HTTPException(403,"当前角色无权提交此模块")
        channel=run.get("collectors",{}).get(scope,run)
        if require_heartbeat and (not channel.get("installation_id") or channel.get("pair_id")!=paired["id"]):
            raise HTTPException(403,"请先由当前配对发送心跳，不能代替另一配置提交证据")
        return {**paired,"scope":scope,"installation_id":paired.get("installation_id") or channel.get("installation_id")}

    @app.get("/api/v1/collector/status")
    def collector_status(request:Request):
        if request.state.role!="collector":raise HTTPException(403,"仅用于扩展校验当前配对")
        paired=request.state.collector
        version=request.query_params.get('version','')[:30]
        # A paired record alone is not proof that an extension is currently reachable.
        if not paired.get('last_seen_at') or (datetime.now(timezone.utc)-datetime.fromisoformat(paired['last_seen_at'])).total_seconds()>25 or paired.get('collector_version')!=version:
            paired={**paired,'last_seen_at':now(),'collector_version':version}
            store.put('pair',paired['id'],paired,'EXTENSION_CONNECTION_VERIFIED')
        return {"paired":True,"scope":paired.get("scope","combined"),"installation_id":paired.get("installation_id"),"version":__version__}

    @app.post('/api/v1/collector/{identifier}/progress')
    async def collection_progress(identifier:str,request:Request):
        authorized_collector(request,identifier)
        body=await request.json()
        stage=body.get('stage');item=body.get('item_id')
        with store.lock:
            run=store.get('run',identifier);plan=store.get('plan',run['plan_id'])
            if run['status']!='RUNNING':raise ValueError('本轮已结束')
            if stage not in {'coupon','price','gift','report'} or (item is not None and item not in {e['item_id'] for e in plan['entries']}):raise ValueError('采集进度范围无效')
            scope=set(run.get('module_scope',plan['modules']))
            if stage=='coupon' and not scope&{'coupon','stock'} or stage in {'price','gift'} and stage not in scope:raise ValueError('采集阶段不在本轮范围内')
            detail=body.get('gift_progress')
            if detail is not None:
                if stage!='gift' or not isinstance(detail,dict) or detail.get('phase') not in {'listing','exporting','verifying','matching','oms'}:raise ValueError('赠品进度阶段无效')
                done,count=detail.get('done'),detail.get('total')
                if type(done) is not int or type(count) is not int or not 0<=done<=count<=2000:raise ValueError('赠品进度计数无效')
                run['gift_progress']={k:detail[k] for k in ('phase','done','total')}
            run['collection_progress']={'stage':stage,'item_id':item,'at':now()}
            store.put('run',identifier,run,'COLLECTION_PROGRESS',identifier)
        return {'ok':True}

    @app.post("/api/v1/collector/disconnect")
    def collector_disconnect(request:Request):
        if request.state.role!="collector":raise HTTPException(403,"仅允许断开当前扩展配对")
        paired=store.get("pair",request.state.collector["id"])
        paired["revoked"]=True
        store.put("pair",paired["id"],paired,"EXTENSION_PAIR_DISCONNECTED")
        return {"paired":False}

    @app.get("/api/v1/collector/jobs")
    def jobs(request:Request):
        result=[]
        for run in store.list("run"):
            if run["status"]!="RUNNING":continue
            plan=store.get("plan",run["plan_id"])
            if request.state.role=="ui":result.append({"run":run,"plan":plan});continue
            scope=request.state.collector.get("scope","combined")
            if scope not in required_roles(plan):continue
            modules=[m for m in run.get("module_scope",plan["modules"]) if m in MODULES[scope]]
            view={**run,"observations":[o for o in run["observations"] if o["module"] in modules]}
            if "collectors" in run:
                view.update({k:run["collectors"][scope].get(k) for k in ("auto_collection","connection","heartbeat_at","collector_version")})
                view.pop("collectors",None)
                view.pop("auto_error",None)
            result.append({"run":view,"plan":{**plan,"original_modules":plan["modules"],"modules":modules},"collector_scope":scope})
        return result

    @app.post("/api/v1/collector/{identifier}/heartbeat")
    async def heartbeat(identifier:str,request:Request):
        b=await request.json()
        paired=authorized_collector(request,identifier,require_heartbeat=False)
        installation=str(b["installation_id"])
        if not 8<=len(installation)<=100:raise ValueError("安装标识长度无效")
        if paired:
            with store.lock:
                current=store.get("pair",paired["id"])
                if current.get("installation_id") not in {None,installation}:raise HTTPException(403,"安装标识与配对不一致")
                if not current.get("installation_id"):
                    current["installation_id"]=installation
                    store.put("pair",current["id"],current,"EXTENSION_INSTALLATION_BOUND")
                paired["installation_id"]=installation
        return service.heartbeat(identifier,str(b["version"]),installation,paired)

    @app.post("/api/v1/collector/{identifier}/observations")
    def observe(identifier:str,body:Observation,request:Request):
        paired=authorized_collector(request,identifier,body.module)
        if paired and body.provenance!="browser":raise HTTPException(403,"扩展不能代替本地官方导入")
        if paired and body.module=="gift" and body.complete:raise HTTPException(403,"完整赠品证据须通过受限官方导出校验入口")
        return service.observe(identifier,body,paired)

    @app.post("/api/v1/collector/{identifier}/gift-exports")
    async def collector_gift_exports(identifier:str,request:Request):
        paired=authorized_collector(request,identifier,"gift")
        if not paired or paired["scope"]!="merchant":raise HTTPException(403,"仅限本轮卖家采集器")
        content=await request.body()
        if len(content)>20*1024*1024:raise ValueError("赠品导出批次超过20MB，保留缺口并分范围复查")
        try:body=json.loads(content)
        except (ValueError,UnicodeDecodeError):raise ValueError("赠品导出批次不是有效JSON") from None
        if not isinstance(body,dict):raise ValueError("赠品导出批次无效")
        return await run_in_threadpool(service.auto_gift_import,identifier,body,paired)

    @app.post('/api/v1/collector/{identifier}/oms-gifts')
    async def collector_oms_gifts(identifier:str,request:Request):
        paired=authorized_collector(request,identifier,'gift')
        if not paired or paired['scope']!='merchant':raise HTTPException(403,'仅限本轮卖家采集器')
        content=await request.body()
        if len(content)>10*1024*1024:raise ValueError('OMS回执超过允许大小')
        return await run_in_threadpool(service.record_oms,identifier,json.loads(content))

    @app.post("/api/v1/collector/{identifier}/event")
    async def collector_event(identifier:str,request:Request):
        store.get("run",identifier)
        paired=authorized_collector(request,identifier)
        body=await request.json()
        if body.get("action") not in {"COLLECTION_STARTED","COLLECTION_INTERRUPTED","PAGE_CAPTURE_FAILED","PAGE_PHASE_CONFIRMED"}:
            raise ValueError("无权写入该审计事件类型")
        store.event(body["action"],{"message":str(body.get("message",""))[:1000],"collector_scope":paired["scope"] if paired else "ui"},identifier)
        return {"ok":True}

    @app.post("/api/v1/collector/{identifier}/auto-state")
    async def auto_state(identifier:str,request:Request):
        body=await request.json()
        paired=authorized_collector(request,identifier)
        return service.auto_state(identifier,body.get("state"),body.get("error"),paired,body.get('login_tab_id'),body.get('login_source','merchant'))

    @app.post("/api/v1/collector/{identifier}/finish")
    def collector_finish(identifier:str,request:Request):
        if request.state.role!="ui":raise HTTPException(403,"采集器不能结束整轮核验，请在本地界面结束")
        return service.finish(identifier)

    @app.post("/api/v1/alerts/{identifier}/confirm")
    def confirm_alert(identifier:str):
        alert=store.get("alert",identifier)
        alert["user_confirmed_at"]=now()
        store.put("alert",identifier,alert,"ALERT_EXPLICITLY_ACKNOWLEDGED",alert.get("run_id"))
        return alert

    @app.post("/api/v1/monitor-sessions")
    async def monitor(request:Request):
        raise HTTPException(410,"已改为按需核查，请点击核查当前券量；无需持续运行程序")

    @app.post("/api/v1/monitor-sessions/{identifier}/stop")
    def monitor_stop(identifier:str):
        doc=store.get("monitor",identifier);doc["state"]="STOPPED"
        store.put("monitor",identifier,doc,"MONITOR_STOPPED_BY_USER")
        for run in store.list("run"):
            if run.get("monitor_id")==identifier and run["status"]=="RUNNING":service.finish(run["id"],interrupted=True)
        return doc

    resource=Path(getattr(sys,"_MEIPASS",Path(__file__).resolve().parents[2]))
    frontend=resource/"frontend"/"dist"
    if frontend.exists():app.mount("/",StaticFiles(directory=frontend,html=True),name="ui")
    else:
        @app.get("/")
        def not_built():return Response("前端尚未构建，请按README执行构建。",media_type="text/plain")
    return app
