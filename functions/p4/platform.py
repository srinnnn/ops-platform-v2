"""P4-owned local coordinator. Production identity is deliberately unavailable."""
from __future__ import annotations
import hashlib, json, sqlite3, threading, uuid
from datetime import datetime,timezone,timedelta
from pathlib import Path
from urllib.parse import urlsplit
import httpx
from fastapi import BackgroundTasks, FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from .core_files import FileArchiveError, ServiceFileArchive
from .file_archive import initialize_archive, MAX_FILE_BYTES, TaskFileArchive

TOOLS = frozenset(('anf','biore','rapido','rituals','columbia'))
def canonical(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode()
def digest(value): return hashlib.sha256(canonical(value)).hexdigest()

class CoreClient:
    def __init__(self,url,identity,*,mode):
        p=urlsplit(url)
        if mode!='local_synthetic' or p.scheme!='http' or p.hostname!='127.0.0.1' or p.username or p.password or p.query or p.fragment:
            raise ValueError('LOCAL_SYNTHETIC_CONFIGURATION_REQUIRED')
        self.http=httpx.Client(base_url=url.rstrip('/')+'/api/core/v1',headers={'X-Synthetic-Identity':identity},timeout=10,follow_redirects=False)
    def request(self,method,path,**kwargs):
        response=self.http.request(method,path,**kwargs)
        response.raise_for_status()
        return response.json()
    def permissions(self,brand,app):
        return self.request('GET','/me/permissions',params={'brand_id':brand,'module_id':'P4','application_id':app})
    def allowed(self,brand,app,action):
        return any(p['action']==action for p in self.permissions(brand,app)['permissions'])
    def close(self):self.http.close()

class Store:
    def __init__(self,root):
        self.root=Path(root).resolve();self.root.mkdir(parents=True,exist_ok=True)
        self.lock=threading.RLock()
        self.db=sqlite3.connect(self.root/'tasks.sqlite',check_same_thread=False)
        self.db.execute('CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(owner,key))')
        initialize_archive(self.db)
        self.db.commit()
    def create(self,owner,key,body,*,state="PREPARED"):
        h=digest(body)
        with self.lock, self.db as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT request_hash, body FROM tasks WHERE owner=? AND key=?", (owner, key)).fetchone()
            if row:
                if row[0] != h:
                    raise ValueError("IDEMPOTENCY_CONFLICT")
                return json.loads(row[1])
            task = {**body, "task_id": uuid.uuid4().hex, "employee_id": owner, "state": state,
                    "revision": 1, "review_outcome": None, "created_at": datetime.now(timezone.utc).isoformat()}
            db.execute("INSERT INTO tasks VALUES(?,?,?,?,?)", (task["task_id"], owner, key, h, json.dumps(task)))
            return task
    def get(self,tid):
        with self.lock:row=self.db.execute('SELECT body FROM tasks WHERE id=?',(tid,)).fetchone()
        if not row:raise KeyError(tid)
        return json.loads(row[0])
    def update(self,task,expected):
        with self.lock:
            self.db.execute('BEGIN IMMEDIATE')
            try:
                old=self.get(task['task_id'])
                if old['revision']!=expected:raise ValueError('REVISION_CONFLICT')
                task={**task,'revision':expected+1}
                self.db.execute('UPDATE tasks SET body=? WHERE id=?',(json.dumps(task),task['task_id']));self.db.commit()
                return task
            except BaseException:self.db.rollback();raise

class TaskInput(BaseModel):
    model_config=ConfigDict(extra='forbid')
    tool: str
    brand_id: str=Field(pattern=r'^[A-Za-z0-9_-]{1,160}$')
    shop_id: str=Field(min_length=1,max_length=160)
    application_id: str=Field(pattern=r'^[A-Za-z0-9_-]{1,160}$')
    standard_sha256: str=Field(pattern=r'^[a-f0-9]{64}$')
    operation: str=Field(min_length=1,max_length=80)

def create_app(core_url,root,identities,*,mode='local_synthetic',service_identity='service',
               enable_biore_handoff=False,biore_file_service=None,enable_biore_archive_worker=False):
    if mode!='local_synthetic':raise ValueError('REAL_IDENTITY_CONTRACT_PENDING')
    if enable_biore_archive_worker and not (enable_biore_handoff and biore_file_service is not None):
        raise ValueError('BIORE_ARCHIVE_WORKER_REQUIRES_HANDOFF_AND_SERVICE')
    store=Store(root)
    worker = None
    if enable_biore_archive_worker:
        from .biore_archive_worker import BioreArchiveWorker
        worker = BioreArchiveWorker(store, biore_file_service)
    app=FastAPI(title='P4 local synthetic coordinator', lifespan=worker.lifespan if worker else None)
    app.state.store=store
    @app.middleware('http')
    async def local_origin(request,call_next):
        if request.url.hostname not in ('127.0.0.1','testserver'):
            return JSONResponse({'detail':'LOCAL_HOST_REQUIRED'},status_code=403)
        origin=request.headers.get('origin')
        if origin and origin!=str(request.base_url).rstrip('/'):
            return JSONResponse({'detail':'LOCAL_ORIGIN_REQUIRED'},status_code=403)
        return await call_next(request)
    def actor(token):
        credential=identities.get(token)
        if not credential:raise HTTPException(401,'UNAUTHENTICATED')
        client=CoreClient(core_url,credential,mode=mode)
        try:employee=client.request('GET','/me')['employee_id']
        except httpx.HTTPStatusError as e:client.close();raise HTTPException(e.response.status_code,'CORE_IDENTITY_UNAVAILABLE' if e.response.status_code>=500 else 'CORE_IDENTITY_REJECTED')
        return employee,client
    def authorize(token,task,action):
        employee,client=actor(token)
        try:
            if employee!=task['employee_id'] or not client.allowed(task['brand_id'],task['application_id'],action):raise HTTPException(403,'PERMISSION_DENIED')
        except httpx.HTTPStatusError as e:raise HTTPException(e.response.status_code,'CORE_AUTHORIZATION_UNAVAILABLE' if e.response.status_code>=500 else 'CORE_AUTHORIZATION_REJECTED')
        finally:client.close()
    @app.post('/api/p4/v1/tasks',status_code=201)
    def create(body:TaskInput,x_p4_identity:str=Header(),idempotency_key:str=Header()):
        if body.tool not in TOOLS:raise HTTPException(422,'UNKNOWN_TOOL')
        if not 1<=len(idempotency_key)<=160:raise HTTPException(422,'INVALID_KEY')
        employee,client=actor(x_p4_identity)
        try:
            if not client.allowed(body.brand_id,body.application_id,'execute'):raise HTTPException(403,'PERMISSION_DENIED')
            return store.create(employee,idempotency_key,body.model_dump())
        except ValueError as e:raise HTTPException(409,str(e))
        except httpx.HTTPStatusError as e:raise HTTPException(e.response.status_code,'CORE_AUTHORIZATION_UNAVAILABLE' if e.response.status_code>=500 else 'CORE_AUTHORIZATION_REJECTED')
        finally:client.close()
    @app.get('/api/p4/v1/tasks/{tid}')
    def get(tid:str,x_p4_identity:str=Header()):
        try:task=store.get(tid)
        except KeyError:raise HTTPException(404,'TASK_NOT_FOUND')
        authorize(x_p4_identity,task,'view')
        archive = TaskFileArchive(store).snapshot(tid)
        return {**task, 'file_archive':archive} if archive is not None else task
    if enable_biore_handoff:
        from .biore_handoff import HANDOFF_PATH, receive_biore_package

        archive_ledger = TaskFileArchive(store)
        service_files = (ServiceFileArchive(biore_file_service)
                         if worker is None and biore_file_service is not None else None)

        @app.put(HANDOFF_PATH)
        async def accept_biore_handoff(
            task_id: str, request: Request, background_tasks: BackgroundTasks, x_p4_identity: str = Header(),
            x_p4_execution_id: str = Header(), x_p4_archive_sha256: str = Header(),
        ):
            try:
                task = await run_in_threadpool(store.get, task_id)
            except KeyError:
                raise HTTPException(404, "TASK_NOT_FOUND")
            await run_in_threadpool(authorize, x_p4_identity, task, "execute")
            if (task["tool"] != "biore" or task["state"] not in ("COMPLETED", "UNKNOWN")
                    or not task.get("local_result") or task.get("execution_id") != x_p4_execution_id):
                raise HTTPException(409, "ARCHIVE_RESULT_BINDING_MISMATCH")
            if request.headers.get("content-type", "").split(";", 1)[0] != "application/zip":
                raise HTTPException(415, "ARCHIVE_PACKAGE_TYPE_INVALID")
            content = bytearray()
            async for chunk in request.stream():
                if len(content) + len(chunk) > MAX_FILE_BYTES:
                    raise HTTPException(413, "FILE_SIZE_LIMIT")
                content.extend(chunk)
            if hashlib.sha256(content).hexdigest() != x_p4_archive_sha256:
                raise HTTPException(422, "ARCHIVE_PACKAGE_HASH_MISMATCH")
            try:
                archive = await run_in_threadpool(receive_biore_package, store, task, bytes(content))
            except FileArchiveError as error:
                if str(error) in ("FILE_SIZE_LIMIT", "FILE_PHASE_SIZE_LIMIT"):
                    raise HTTPException(413, str(error)) from error
                if str(error) == "ARCHIVE_PACKAGE_INVALID":
                    raise HTTPException(422, str(error)) from error
                raise HTTPException(409, str(error)) from error
            if service_files is not None and archive["state"] == "PENDING":
                background_tasks.add_task(archive_ledger.transfer, task, service_files)
            return archive
    @app.post('/api/p4/v1/tasks/{tid}/dispatch')
    def dispatch(tid:str,x_p4_identity:str=Header()):
        try:task=store.get(tid)
        except KeyError:raise HTTPException(404,'TASK_NOT_FOUND')
        authorize(x_p4_identity,task,'execute')
        if task.get('execution_id'):return task
        if task['state']!='PREPARED':raise HTTPException(409,'DISPATCH_REQUIRES_RECONCILIATION')
        task=store.update({**task,'state':'DISPATCHING'},task['revision'])
        issued=datetime.now(timezone.utc)
        envelope={'protocol_version':'1.1-draft.1','message_type':'EXECUTION_REQUEST','source_application':'ops-p4-review','task_id':tid,'task_type':'review','application_id':task['application_id'],'brand_id':task['brand_id'],'target_account_ref':digest([task['brand_id'],task['shop_id']]),'execution_target':'EMPLOYEE_AGENT','payload_schema_version':'1.0.0','payload_ref':tid,'issued_at':issued.isoformat(timespec='microseconds').replace('+00:00','Z'),'expires_at':(issued+timedelta(minutes=10)).isoformat(timespec='microseconds').replace('+00:00','Z'),'idempotency_key':tid,'required_runtime_capabilities':['review'],'required_agent_version':'1.0.0'}
        client=CoreClient(core_url,service_identity,mode=mode)
        try:
            # The test-only delegated service identity must match this task's actor.
            if client.request('GET','/me')['employee_id']!=task['employee_id']:
                raise ValueError('SERVICE_DELEGATION_MISMATCH')
            receipt=client.request('POST','/automation/executions',json=envelope)
            return store.update({**task,'state':'QUEUED','execution_id':receipt['execution_id']},task['revision'])
        except (httpx.HTTPError,ValueError):
            store.update({**task,'state':'UNKNOWN'},task['revision'])
            raise HTTPException(503,'DISPATCH_OUTCOME_UNKNOWN')
        finally:client.close()
    return app
