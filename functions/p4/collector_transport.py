"""Task-bound raw collection transport; standard library only."""
import json
import threading
import uuid
from pathlib import Path

class CollectorSession:
    """An ephemeral, lease-checked loopback transport, independent of synthetic Store.

    Only raw JSON is staged. Chunking preserves the native 1 MiB frame boundary;
    neither the bridge credential nor device bearer is returned to the extension.
    """
    CHUNK = 192 * 1024

    def __init__(self, bridge, channel, *, max_bytes=10 * 1024 * 1024):
        self.bridge, self.channel, self.max_bytes = bridge, Path(channel), max_bytes
        self.lock = threading.RLock()
        self.uploads, self.downloads = {}, {}
        self.last_task = None
        self.consumed = False
        self.closed = False
        self.stop_facts = None
        self.token = uuid.uuid4().hex + uuid.uuid4().hex

    def dispatch(self, message):
        import base64
        import hashlib
        with self.lock:
            if self.closed:
                raise ValueError('COLLECTOR_CHANNEL_CLOSED')
            if not isinstance(message, dict) or message.get('task_id') != self.bridge.tid:
                raise ValueError('COLLECTOR_TASK_MISMATCH')
            self.bridge.verify_lease()
            op = message.get('op')
            if op == 'collector_abort' and self.bridge.tool == 'rituals':
                if self.last_task is None:
                    self.bridge.stage = 'INTERRUPTED'
                else:
                    # A lost native reply cannot revoke an already submitted POST.
                    self.consumed = True
                return {'task_id': self.bridge.tid, 'stopped': True}
            if op == 'collector_finish':
                if self.last_task is None:
                    raise ValueError('COLLECTOR_RESULT_NOT_RECEIVED')
                self.consumed = True
                return {'task_id': self.bridge.tid, 'received': True}
            if op == 'collector_upload_start':
                if self.uploads or type(message.get('size')) is not int or not 0 < message['size'] <= self.max_bytes:
                    raise ValueError('COLLECTOR_UPLOAD_LIMIT')
                if not isinstance(message.get('sha256'), str) or len(message['sha256']) != 64:
                    raise ValueError('COLLECTOR_UPLOAD_HASH_REQUIRED')
                key = uuid.uuid4().hex
                self.uploads[key] = {'size': message['size'], 'sha256': message['sha256'], 'data': bytearray()}
                return {'upload_id': key}
            if op == 'collector_upload_chunk':
                entry = self.uploads.get(message.get('upload_id'))
                if entry is None or message.get('offset') != len(entry['data']):
                    raise ValueError('COLLECTOR_UPLOAD_ORDER')
                data = base64.b64decode(message.get('data', ''), validate=True)
                if not data or len(data) > self.CHUNK or len(entry['data']) + len(data) > entry['size']:
                    raise ValueError('COLLECTOR_UPLOAD_LIMIT')
                entry['data'].extend(data)
                return {'offset': len(entry['data'])}
            if op == 'collector_upload_commit':
                entry = self.uploads.pop(message.get('upload_id'), None)
                if (entry is None or len(entry['data']) != entry['size'] or
                        hashlib.sha256(entry['data']).hexdigest() != entry['sha256']):
                    raise ValueError('COLLECTOR_UPLOAD_MISMATCH')
                decoded = json.loads(entry['data'])
                if decoded.get('op') not in ('collector_capture', 'collector_coupon_review', 'collector_plan'):
                    raise ValueError('UNSUPPORTED_OPERATION')
                return self.dispatch(decoded)
            if op == 'collector_download_chunk':
                entry = self.downloads.get(message.get('download_id'))
                offset = message.get('offset')
                if entry is None or type(offset) is not int or offset != entry['offset']:
                    raise ValueError('COLLECTOR_DOWNLOAD_ORDER')
                data = entry['data'][offset:offset + self.CHUNK]
                entry['offset'] += len(data)
                if entry['offset'] == len(entry['data']):
                    del self.downloads[message['download_id']]
                return {'data': base64.b64encode(data).decode(), 'offset': offset + len(data)}
            if op == 'collector_context':
                value = self.bridge.context()
            elif op == 'collector_plan' and self.bridge.tool == 'rituals':
                value = self.bridge.plan(message.get('packet'))
            elif op == 'collector_capture':
                value = self.bridge.capture(message.get('packet'))
                self.last_task = value
                self.consumed = False
            elif op == 'collector_coupon_review':
                value = self.bridge.coupon_review(message.get('packet'))
                self.last_task = value
                self.consumed = False
            else:
                raise ValueError('UNSUPPORTED_OPERATION')
            data = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            if len(data) > self.max_bytes:
                raise ValueError('COLLECTOR_RESPONSE_LIMIT')
            if len(data) > self.CHUNK:
                self.downloads.clear()
                key = uuid.uuid4().hex
                self.downloads[key] = {'data': data, 'offset': 0}
                return {'collector_download': {'download_id': key, 'size': len(data),
                                               'sha256': hashlib.sha256(data).hexdigest()}}
            return value

    def __enter__(self):
        import hmac
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        session = self

        class Handler(BaseHTTPRequestHandler):
            def setup(self):
                super().setup()
                self.connection.settimeout(10)

            def log_message(self, *_):
                pass

            def do_POST(self):
                if (self.path != '/collector' or not hmac.compare_digest(
                        self.headers.get('Authorization', ''), 'Bearer ' + session.token)):
                    self.send_error(403)
                    return
                try:
                    size = int(self.headers.get('Content-Length', '0'))
                    if not 0 < size <= 1024 * 1024:
                        raise ValueError('FRAME_TOO_LARGE')
                    self.connection.settimeout(10)
                    raw = self.rfile.read(size)
                    if len(raw) != size:
                        raise ValueError('TRUNCATED_FRAME')
                    value = session.dispatch(json.loads(raw))
                    reply = {'ok': True, 'result': value}
                except Exception as exc:
                    reply = {'ok': False, 'error': str(exc) if isinstance(exc, ValueError) else 'COLLECTOR_UNAVAILABLE'}
                data = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        # Shutdown evidence requires every handler to exit, not just the accept loop.
        self.server.daemon_threads = False
        self.server.block_on_close = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.channel.parent.mkdir(parents=True, exist_ok=True)
        try:
            # Two task grants must never replace each other's discovery channel.
            # A crash leaves a reconciliation marker rather than authorizing replay.
            with self.channel.open('x', encoding='utf-8') as stream:
                json.dump({'port': self.server.server_port, 'token': self.token,
                           'task_id': self.bridge.tid, 'tool': self.bridge.tool}, stream)
        except FileExistsError:
            self.server.server_close()
            raise ValueError('COLLECTOR_CHANNEL_RECONCILIATION_REQUIRED') from None
        self.thread.start()
        return self

    def __exit__(self, *_):
        # Dispatch holds this lock through its lease check and operation. Once
        # acquired, all prior business calls have finished and later ones refuse.
        with self.lock:
            self.closed = True
        # Remove only this session's discovery file; never remove a newer session.
        try:
            if json.loads(self.channel.read_text('utf-8')).get('token') == self.token:
                self.channel.unlink()
        finally:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join(timeout=2)
            if self.thread.is_alive():
                raise ValueError('COLLECTOR_RPC_STOP_UNCONFIRMED')
            self.stop_facts = {'closed': True, 'active_operations': 0}
