"""现员工客户端内置的 BAPE 原始采集运行层，不依赖旧核价发行包。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict
import json
from pathlib import Path
import re
from types import SimpleNamespace

from .bape_collector import BapeCollector


class RawCollector(BapeCollector):
    def step(self, ident):
        from .tools.bape.client_collector.catalog_exports import CatalogExportIntent, catalog_export_task_count
        directory = self.directory(ident)
        path = directory / "state.json"
        state = json.loads(path.read_text("utf8")) if path.exists() else {"id": ident, "phase": "PREPARING", "shop_id": self.shop_id}
        if state["shop_id"] != self.shop_id:
            raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
        if state["phase"] in ("COMPLETE", "FAILED"):
            return self.public(state)
        try:
            if "intent" not in state:
                intent = self.backend.prepare_catalog_export(ident, directory)
                if (intent.run_id != ident or intent.brand_code != "BAPE" or intent.store_id != self.shop_id
                        or intent.container_format != "ZIP" or intent.exclusive_operator is not True):
                    raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
                state.update(intent=asdict(intent), phase="SUBMITTING", platform_ids=[])
                self.save(state)  # 未知提交只读回，不能重试提交。
                receipt = self.backend.submit_catalog_export(intent)
                if receipt.acknowledged is not True:
                    raise ValueError("BAPE_CAPTURE_SUBMISSION_UNKNOWN")
                state.update(platform_ids=list(receipt.platform_ids), phase="WAITING_EXPORT")
            else:
                intent = CatalogExportIntent(**{**state["intent"], "baseline_ids": tuple(state["intent"]["baseline_ids"])})
                status = self.backend.poll_catalog_export(intent, tuple(state["platform_ids"]))
                state["phase"] = {"WAITING_FOR_OPERATOR": "WAITING_FOR_USER", "AMBIGUOUS": "UNKNOWN", "PENDING": "WAITING_EXPORT", "FAILED": "FAILED", "COMPLETE": "DOWNLOADING"}[status.state]
                if status.state == "COMPLETE":
                    ids = [part.task_id for part in status.parts]
                    if (len(ids) != catalog_export_task_count(intent) or len(set(ids)) != len(ids)
                            or any(part.status != "COMPLETE" or part.task_id in intent.baseline_ids for part in status.parts)
                            or (state["platform_ids"] and set(ids) != set(state["platform_ids"]))):
                        raise ValueError("BAPE_CAPTURE_PARTS_INCOMPLETE")
                    state["platform_ids"] = ids
                    self.save(state)
                    item = self.backend.download_catalog_export(intent, status.parts[0], directory / "downloads")
                    if item.task_id != ids[0] or item.file_name != status.parts[0].file_name:
                        raise ValueError("BAPE_CAPTURE_DOWNLOAD_IDENTITY_MISMATCH")
                    self._read_file(item.path, item.sha256, item.size, directory)
                    state.update(file={k: v for k, v in asdict(item).items() if k in {"task_id", "file_name", "sha256", "size", "created_at", "downloaded_at", "workbook_count"}}, file_path=str(item.path), phase="COMPLETE")
            state.pop("error", None)
        except Exception as exc:
            # 登录等待可继续读回；任何可能已提交的异常都不能回到PREPARING。
            reason = str(exc).split(":")[0]
            if reason in {"WAITING_FOR_OPERATOR_LOGIN", "LOGIN_REQUIRED", "PRICE_BROWSER_NOT_CONNECTED", "PRICE_LOGIN_REQUIRED"}:
                state["phase"] = "WAITING_FOR_USER"
            elif reason == "CATALOG_EXPORT_LOGIN_CHANGED":
                state["phase"] = "FAILED"
            else:
                state["phase"] = "UNKNOWN" if "intent" in state else "FAILED"
            state["error"] = "BAPE_CAPTURE_" + state["phase"]
        self.save(state)
        return self.public(state)


class BapeClientRuntime:
    def __init__(self, root, scope, store_name, signer, *, verify_private_root,
                 browser_factory=None, backend=None):
        from .bape_stop_receipts import BapeCollectionStopReceipts, Execution
        from .tools.bape.client_collector.price_browser import CollectorBackend
        self.scope = Execution.model_validate(scope).model_dump()
        if (not re.fullmatch('[a-f0-9]{32}', self.scope['task_id']) or
                not callable(verify_private_root) or not store_name or signer is None or
                signer[0] != self.scope['brand_id']):
            raise ValueError('BAPE_CLIENT_AUTHORITY_REQUIRED')
        self.root = Path(root).absolute()
        if self.root.resolve() != self.root or any(p.is_symlink() for p in (self.root, *self.root.parents)):
            raise ValueError('BAPE_CLIENT_PRIVATE_PATH_REQUIRED')
        verify_private_root()
        if not self.root.is_dir():
            raise ValueError('BAPE_CLIENT_PRIVATE_PATH_REQUIRED')
        self.verify_private_root = verify_private_root
        self.backend = backend or CollectorBackend(self.root, store_name, verify_private_root, browser_factory)
        if (self.backend.brand_code, self.backend.store_name) != ('BAPE', store_name):
            raise ValueError('BAPE_CLIENT_STORE_MISMATCH')
        self.collector = RawCollector(self.backend, self.root / 'captures', self.scope['store_id'])
        self.stops = BapeCollectionStopReceipts(self.root / 'stop-receipts', self.scope['store_id'], signer)
        self.stops.collector = self.collector
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='bape-raw-collector')
        self.active_operation = False
        self.closed = False
        self.connection = {'state':'NOT_CONNECTED'}
        self.service = SimpleNamespace(pool=self.pool, backend=self.backend, connection=self.connection,
            _disconnect=self.disconnect, store=SimpleNamespace(has_active_price_work=lambda:self.active_operation))

    def call(self, operation, *args):
        return self.pool.submit(operation, *args).result()

    def contract(self):
        from .tools.bape.client_collector.catalog_export_browser import CatalogExportBrowser
        value = CatalogExportBrowser(self.backend)._contract()
        if (value['store_id'] != self.scope['store_id'] or value.get('container_format') != 'ZIP' or
                value.get('exclusive_operator') is not True):
            raise ValueError('BAPE_CLIENT_STORE_MISMATCH')
        return value

    def check_task(self, ident, *, existing=False):
        if ident != self.scope['task_id']:
            raise ValueError('BAPE_CLIENT_TASK_SCOPE_MISMATCH')
        if existing:
            state = self.root / 'captures' / ident / 'state.json'
            binding = self.stops._path(ident)
            if not state.is_file() or state.resolve() != state or not binding.is_file():
                raise ValueError('BAPE_CLIENT_CAPTURE_NOT_FOUND')
            row = self.stops._read(binding)
            if row.get('scope') != self.scope or row.get('run_id') != ident:
                raise ValueError('BAPE_CLIENT_TASK_SCOPE_MISMATCH')
            if self.collector.status(ident)['phase'] != 'COMPLETE' and self.stops.active != ident:
                raise ValueError('BAPE_CLIENT_TASK_SCOPE_MISMATCH')

    def advance(self, ident):
        self.check_task(ident)
        status = self.collector.status(ident)
        if status['phase'] == 'COMPLETE':
            return status
        if self.stops.close_future is not None:
            raise ValueError('P4_STOP_NOT_CONFIRMED')
        self.verify_private_root()
        self.contract()  # Original evidence/identity checks precede any browser/export action.
        if self.connection['state'] == 'NOT_CONNECTED':
            self.backend.connect()
            self.connection['state'] = 'CONNECTED'
        self.active_operation = True
        try:
            return self.collector.step(ident)
        finally:
            self.active_operation = False

    def disconnect(self):
        self.backend.close()
        self.connection['state'] = 'NOT_CONNECTED'

    def close(self):
        if self.closed:
            return
        try:
            self.call(self.disconnect)
        finally:
            self.pool.shutdown(wait=True)
            self.closed = True


def create_bape_client_app(runtime, bearer):
    """与既有 P4 worker 的本地 API 保持一致；没有旧核价路由。"""
    import secrets
    from fastapi import FastAPI, Request, Response, HTTPException
    from fastapi.concurrency import run_in_threadpool
    if not isinstance(bearer, str) or not bearer.isascii() or len(bearer) < 32:
        raise ValueError('P4_LOCAL_TOOL_BEARER_REQUIRED')
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    prefix = '/api/v1/brands/BAPE/prices'

    @app.middleware('http')
    async def authenticate(request, call_next):
        if (request.headers.get('origin') or request.url.query or
                not secrets.compare_digest(request.headers.get('authorization', '').encode(), ('Bearer ' + bearer).encode())):
            return Response(status_code=403)
        if request.method == 'POST':
            raw = bytearray()
            async for part in request.stream():
                if len(raw) + len(part) > 4096:
                    return Response(status_code=413)
                raw.extend(part)
            request._body = bytes(raw)
        return await call_next(request)

    def require(ident, existing=False):
        try:
            runtime.check_task(ident, existing=existing)
        except ValueError:
            raise HTTPException(404, 'BAPE_CLIENT_CAPTURE_NOT_FOUND') from None

    @app.get(prefix + '/status')
    async def status():
        try:
            await run_in_threadpool(runtime.call, runtime.contract)
            ready = True
        except (OSError, ValueError):
            ready = False
        return {'brand_code':'BAPE','store_id':runtime.scope['store_id'],
                'capabilities':{'catalog_export_collection':ready,'catalog_export_verification':False,
                                'p4_stop_proof':True},'p4_stop_proof_brand_id':runtime.scope['brand_id']}

    @app.post(prefix + '/captures')
    async def capture(request: Request):
        body = await request.json()
        if not isinstance(body, dict) or set(body) != {'task_id','p4_execution'}:
            raise HTTPException(422, 'BAPE_CAPTURE_REQUEST_INVALID')
        require(body['task_id'])
        if body['p4_execution'] != runtime.scope or request.headers.get('idempotency-key') != body['task_id']:
            raise HTTPException(409, 'BAPE_CLIENT_TASK_SCOPE_MISMATCH')
        def collect():
            try:
                runtime.contract()
            except (ValueError, OSError):
                raise HTTPException(503, 'BAPE_CLIENT_CONTRACT_UNAVAILABLE') from None
            runtime.stops.bind_collection(body['p4_execution'], body['task_id'])
            return runtime.advance(body['task_id'])
        return await run_in_threadpool(runtime.call, collect)

    @app.get(prefix + '/captures/{ident}')
    async def capture_status(ident: str):
        def collect():
            require(ident, True)
            return runtime.advance(ident)
        return await run_in_threadpool(runtime.call, collect)

    @app.get(prefix + '/captures/{ident}/content')
    async def content(ident: str):
        def read():
            require(ident, True)
            return runtime.collector.content(ident)
        data = await run_in_threadpool(runtime.call, read)
        return Response(data, media_type='application/zip', headers={'Cache-Control':'no-store'})

    @app.post(prefix + '/p4-stop-receipts')
    async def stop_receipt(request: Request):
        from .bape_stop_receipts import ReceiptRequest
        try:
            raw = ReceiptRequest.model_validate(await request.json()).model_dump()
            if {k:v for k,v in raw.items() if k!='local_run_id'} != runtime.scope:
                raise ValueError()
        except ValueError:
            raise HTTPException(409, 'BAPE_CLIENT_TASK_SCOPE_MISMATCH') from None
        return runtime.stops.receipt(raw, runtime.service)

    return app


@contextmanager
def serve_bape_client(runtime, bearer):
    """由现客户端内部调用，服务退出后关闭专属浏览器；不新增客户端入口。"""
    import socket
    import threading
    import time
    import uvicorn
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    config = uvicorn.Config(create_bape_client_app(runtime, bearer), host='127.0.0.1',
                            access_log=False, log_level='error')
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, kwargs={'sockets':[sock]}, daemon=True)
    try:
        thread.start()
        deadline = time.monotonic() + 10
        while not server.started:
            if not thread.is_alive() or time.monotonic() > deadline:
                raise ValueError('BAPE_CLIENT_SERVER_NOT_READY')
            thread.join(.01)
        yield 'http://127.0.0.1:' + str(sock.getsockname()[1])
    finally:
        server.should_exit = True
        thread.join(timeout=15)
        sock.close()
        runtime.close()
