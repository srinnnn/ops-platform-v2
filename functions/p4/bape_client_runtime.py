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
        if (state["shop_id"] != self.shop_id or state.get("id") != ident
                or "intent" in state and (state["intent"]["brand_code"], state["intent"]["store_id"],
                    state["intent"]["run_id"]) != (self.brand_code, self.shop_id, ident)):
            raise ValueError("BAPE_CAPTURE_SCOPE_MISMATCH")
        if state["phase"] in ("COMPLETE", "FAILED"):
            return self.public(state)
        try:
            if "intent" not in state:
                intent = self.backend.prepare_catalog_export(ident, directory)
                if (intent.run_id != ident or intent.brand_code != self.brand_code or intent.store_id != self.shop_id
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


class AapeRawCollector(RawCollector):
    brand_code = "AAPE"


class BapeClientRuntime:
    brand_code = "BAPE"

    def __init__(self, root, scope, store_name, signer, *, verify_private_root,
                 browser_factory=None, backend=None):
        from .bape_stop_protocol import CollectionReceiptState, execution_scope
        from .tools.bape.client_collector.price_browser import CollectorBackend
        self.validate_scope = execution_scope
        receipt_type = CollectionReceiptState
        if self.brand_code == "AAPE":
            from .bape_stop_protocol import AapeCollectionReceiptState, aape_execution_scope
            self.validate_scope = aape_execution_scope
            receipt_type = AapeCollectionReceiptState
        self.scope = self.validate_scope(scope)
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
        if backend is None:
            self.backend.brand_code = self.brand_code
        if (self.backend.brand_code, self.backend.store_name) != (self.brand_code, store_name):
            raise ValueError('BAPE_CLIENT_STORE_MISMATCH')
        collector_type = AapeRawCollector if self.brand_code == "AAPE" else RawCollector
        self.collector = collector_type(self.backend, self.root / 'captures', self.scope['store_id'])
        self.stops = receipt_type(self.root / 'stop-receipts', self.scope['store_id'], signer)
        self.stops.collector = self.collector
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix=self.brand_code.lower() + '-raw-collector')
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


class AapeClientRuntime(BapeClientRuntime):
    brand_code = "AAPE"

    def __init__(self, *args, contract_version, **kwargs):
        self.contract_version = contract_version
        super().__init__(*args, **kwargs)

    def contract(self):
        contract = super().contract()
        if contract["version"] != self.contract_version:
            raise ValueError("AAPE_CLIENT_CONTRACT_MISMATCH")
        return contract


def create_bape_client_handler(runtime, bearer):
    """Original five local HTTP routes over the existing standard-library transport."""
    import secrets
    from http.server import BaseHTTPRequestHandler
    from .bape_stop_protocol import ProtocolError
    if not isinstance(bearer, str) or not bearer.isascii() or len(bearer) < 32:
        raise ValueError('P4_LOCAL_TOOL_BEARER_REQUIRED')
    prefix = '/api/v1/brands/' + runtime.brand_code + '/prices'

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(10)

        def log_message(self, *_):
            pass

        def reply(self, status, value, *, binary=False):
            content = value if binary else json.dumps(value, ensure_ascii=False, allow_nan=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/zip' if binary else 'application/json')
            self.send_header('Content-Length', str(len(content)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(content)

        def read_json(self):
            lengths = self.headers.get_all('Content-Length', [])
            if self.headers.get('Transfer-Encoding') or len(lengths) != 1 or not re.fullmatch('[0-9]+', lengths[0]):
                raise ProtocolError(413, 'BAPE_CAPTURE_REQUEST_TOO_LARGE')
            size = int(lengths[0])
            if size > 4096:
                raise ProtocolError(413, 'BAPE_CAPTURE_REQUEST_TOO_LARGE')
            if size == 0:return None
            raw = self.rfile.read(size)
            if len(raw) != size:
                raise ProtocolError(422, 'BAPE_CAPTURE_REQUEST_INVALID')
            try:
                return json.loads(raw)
            except (ValueError, RecursionError):
                raise ProtocolError(422, 'BAPE_CAPTURE_REQUEST_INVALID') from None

        def require(self, ident, existing=False):
            try:
                runtime.check_task(ident, existing=existing)
            except ValueError:
                raise ProtocolError(404, 'BAPE_CLIENT_CAPTURE_NOT_FOUND') from None

        def dispatch(self):
            if (self.headers.get('Origin') or '?' in self.path or
                    len(self.headers.get_all('Authorization', [])) != 1 or
                    not secrets.compare_digest(self.headers.get('Authorization', '').encode(), ('Bearer ' + bearer).encode())):
                raise ProtocolError(403, 'BAPE_CLIENT_AUTHORITY_REQUIRED')
            body = self.read_json() if self.command == 'POST' else None
            if self.command == 'GET' and self.path == prefix + '/status':
                try:
                    runtime.call(runtime.contract)
                    ready = True
                except (OSError, ValueError):
                    ready = False
                return {'brand_code':runtime.brand_code,'store_id':runtime.scope['store_id'],
                    'capabilities':{'catalog_export_collection':ready,'catalog_export_verification':False,'p4_stop_proof':True},
                    'p4_stop_proof_brand_id':runtime.scope['brand_id']}, False
            if self.command == 'POST' and self.path == prefix + '/captures':
                if not isinstance(body, dict) or set(body) != {'task_id','p4_execution'}:
                    raise ProtocolError(422, 'BAPE_CAPTURE_REQUEST_INVALID')
                self.require(body['task_id'])
                try:
                    scope = runtime.validate_scope(body['p4_execution'])
                except ValueError:
                    raise ProtocolError(409, 'BAPE_CLIENT_TASK_SCOPE_MISMATCH') from None
                if scope != runtime.scope or self.headers.get('Idempotency-Key') != body['task_id']:
                    raise ProtocolError(409, 'BAPE_CLIENT_TASK_SCOPE_MISMATCH')
                def collect():
                    try:
                        runtime.contract()
                    except (ValueError, OSError):
                        raise ProtocolError(503, 'BAPE_CLIENT_CONTRACT_UNAVAILABLE') from None
                    runtime.stops.bind_collection(scope, body['task_id'])
                    return runtime.advance(body['task_id'])
                return runtime.call(collect), False
            match = re.fullmatch(re.escape(prefix) + r'/captures/([A-Za-z0-9._-]{1,128})(/content)?', self.path)
            if self.command == 'GET' and match:
                ident, content = match.groups()
                def collect():
                    self.require(ident, True)
                    return runtime.collector.content(ident) if content else runtime.advance(ident)
                return runtime.call(collect), bool(content)
            if self.command == 'POST' and self.path == prefix + '/p4-stop-receipts':
                try:
                    raw = runtime.validate_scope(body, receipt=True)
                    if {k:v for k,v in raw.items() if k!='local_run_id'} != runtime.scope:
                        raise ValueError()
                except ValueError:
                    raise ProtocolError(409, 'BAPE_CLIENT_TASK_SCOPE_MISMATCH') from None
                return runtime.call(runtime.stops.receipt, raw, runtime.service), False
            raise ProtocolError(404, 'BAPE_CLIENT_ROUTE_NOT_FOUND')

        def handle_request(self):
            try:
                value, binary = self.dispatch()
                self.reply(200, value, binary=binary)
            except ProtocolError as error:
                self.reply(error.status_code, {'detail':error.detail})
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception:
                self.reply(500, {'detail':'BAPE_CLIENT_UNAVAILABLE'})

        do_GET = handle_request
        do_POST = handle_request
        do_PUT = handle_request
        do_DELETE = handle_request
        do_PATCH = handle_request
        do_OPTIONS = handle_request
        do_HEAD = handle_request
    return Handler


@contextmanager
def serve_bape_client(runtime, bearer):
    """Task-lifetime loopback only; wait for every handler before browser teardown."""
    import threading
    from http.server import ThreadingHTTPServer
    server = ThreadingHTTPServer(('127.0.0.1', 0), create_bape_client_handler(runtime, bearer))
    server.daemon_threads = False
    server.block_on_close = True
    thread = threading.Thread(target=lambda:server.serve_forever(poll_interval=.05), daemon=True)
    started = False
    try:
        thread.start()
        started = True
        yield 'http://127.0.0.1:' + str(server.server_port)
    finally:
        try:
            if started:server.shutdown()
            server.server_close()
            if started:thread.join(timeout=2)
            if started and thread.is_alive():
                raise ValueError('BAPE_CLIENT_SERVER_STOP_UNCONFIRMED')
        finally:
            runtime.close()
