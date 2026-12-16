"""Serial, device-bound SIT connection state for the native window.

The caller owns the GUI thread and invokes this model from one background
thread. An online matching binding may receive one authorized execution at a time.
"""
from datetime import datetime, timezone
from hashlib import sha256
import msvcrt
import json
import os
from pathlib import Path
import stat
import time
import uuid

from browser_control import _reject_reparse
import device_identity as identities
import pending_device_binding as pending_store
from private_data import ensure_private_data_dir
from review_link import MANAGED_APPS
from sit_device_client import DeviceBindingNotReady, SITDeviceClient, begin_binding, _proof_digest, _valid_proof
from version import VERSION

_LOCK = "connection.lock"
_HEARTBEAT_INTERVAL = 20
_STORAGE_BLOCKED = "本机设备记录已过期或无法安全读取；原记录已保留，请核实后重新绑定。"
_NETWORK_BLOCKED = "暂时无法连接上海 SIT，请核实网络或登录授权；设备身份和原请求已保留。"


class ConnectionError(RuntimeError):
    """Only non-sensitive messages may cross the native-window boundary."""


def _safe_lock_file(info):
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
            not getattr(info, "st_file_attributes", 0) & 0x400)


class BoundReview:
    """Resume only the current Windows user's existing, device-bound assignment."""
    def __init__(self, directory, binding):
        self.directory = directory
        self.binding = binding
        self.path = _reject_reparse(directory / ('review-' + binding + '.dpapi'))
        self.payload = None

    def remember(self, url, proof, execution):
        self.url, self.proof, self.execution = url, proof, execution

    def save(self, scope, grant):
        from review_link import validate_dispatch_link
        if scope != validate_dispatch_link(self.url) or self.path.exists():
            raise ConnectionError("已有原任务待核实。")
        item = dict(binding=self.binding, url=self.url, execution=self.execution, proof=self.proof, grant=grant)
        raw = identities._dpapi(json.dumps(item, separators=(',', ':')).encode())
        if len(raw) > 16384:
            raise ConnectionError("无法保存原任务回执。")
        temporary = self.path.with_name(uuid.uuid4().hex + '.tmp')
        try:
            with temporary.open("xb") as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            # On Windows rename refuses to replace an existing protected record.
            temporary.rename(self.path)
        finally:
            temporary.unlink(missing_ok=True)

    def restore(self):
        from review_link import validate_dispatch_link
        try:
            info = self.path.lstat()
        except FileNotFoundError:
            return None
        if not _safe_lock_file(info) or not 0 < info.st_size <= 16384:
            raise ConnectionError("原任务记录待核实。")
        saved = json.loads(identities._dpapi(self.path.read_bytes(), decrypt=True))
        if saved["binding"] != self.binding:
            raise ConnectionError("原任务与本机不符。")
        grant = saved["grant"]
        expires = datetime.fromisoformat(grant["expires_at"].replace("Z", "+00:00"))
        if expires <= datetime.now(timezone.utc):
            self.complete()
            return None
        scope = validate_dispatch_link(saved["url"])
        if (scope["application_id"] not in MANAGED_APPS or not _valid_proof(saved["proof"])
                or any(grant[k] != v for k, v in scope.items())):
            raise ConnectionError("原任务与本机不符。")
        resource = [scope['brand_id'], scope['application_id'], grant['resource_id'], grant['resource_generation']]
        key = sha256(json.dumps(resource, separators=(',', ':')).encode()).hexdigest()
        session = _reject_reparse(self.directory / 'p4-sessions' / key)
        journal = _reject_reparse(session / 'assignment.json')
        if not journal.exists():
            # Never make a fresh claim using a prior grant.
            self.complete()
            return None
        if not _safe_lock_file(journal.lstat()) or journal.stat().st_size > 32 * 1024 * 1024:
            raise ConnectionError("原任务记录待核实。")
        pending = json.loads(journal.read_bytes())
        task = pending["assignment"]
        report = pending.get("report")
        if scope['application_id'] == 'p4-aape-price-verification':
            ready = isinstance(report, dict) and report.get("result_id")
        else:
            closed = pending.get("report", pending)
            ready = isinstance(closed, dict) and closed.get("rituals_closed")
        if task['execution_id'] != saved['execution'] or any(task[k] != v for k,v in scope.items()) or not ready:
            raise ConnectionError("原任务的停止状态待核实，请先核对原电脑。")
        # The worker validates the signed shutdown and original lease before using the snapshot.
        self.remember(saved["url"], saved["proof"], saved["execution"])
        self.payload = grant
        return self.url, self.proof

    def complete(self):
        if self.path.exists() and _safe_lock_file(self.path.lstat()):
            self.path.unlink()
        self.payload = None


class Connection:
    def __init__(self, data_dir, client=None):
        self._lock_file = None
        self._closed = False
        self._identity = None
        self._pending = None
        self._pending_saved = False
        self._blocked = None
        self._online = False
        self._last_heartbeat = None
        self._status = "尚未绑定设备，请连接上海 SIT。"
        try:
            self._directory = ensure_private_data_dir(data_dir)
            self._take_lock()
            self._client = SITDeviceClient() if client is None else client
            self._restore()
        except Exception:
            self.close()
            raise ConnectionError("客户端连接无法安全启动；请关闭另一实例或核实本机数据目录。") from None

    def _take_lock(self):
        path = _reject_reparse(self._directory / _LOCK)
        try:
            before = path.lstat()
        except FileNotFoundError:
            before = None
        if before is not None and (not _safe_lock_file(before) or before.st_size not in (0, 1)):
            raise ConnectionError("连接锁文件无法安全使用。")
        flags = os.O_RDWR | os.O_BINARY | os.O_NOINHERIT
        if before is None:
            flags |= os.O_CREAT | os.O_EXCL
        fd = os.open(path, flags, 0o600)
        stream = os.fdopen(fd, "r+b", buffering=0)
        try:
            info = os.fstat(stream.fileno())
            current = path.lstat()
            if (not _safe_lock_file(info) or not _safe_lock_file(current) or
                    (info.st_dev, info.st_ino) != (current.st_dev, current.st_ino) or
                    info.st_size not in (0, 1)):
                raise ConnectionError("连接锁文件无法安全使用。")
            if info.st_size == 1 and stream.read(1) != b"\x00":
                raise ConnectionError("连接锁文件无法安全使用。")
            stream.seek(0)
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            self._lock_file = stream
            if info.st_size == 0:
                stream.seek(0)
                stream.write(b"\x00")
                os.fsync(stream.fileno())
        except Exception:
            stream.close()
            self._lock_file = None
            raise

    def _open(self):
        if self._closed or self._lock_file is None:
            raise ConnectionError("客户端连接已经关闭。")

    def _restore(self):
        try:
            if (self._directory / identities._FILENAME).exists():
                self._identity = identities.load_device_identity(self._directory)
                self._basic_identity(self._identity)
            if (self._directory / pending_store._FILENAME).exists():
                self._pending = pending_store.load_pending_binding(self._directory)
                self._pending_saved = True
        except Exception:
            self._blocked = _STORAGE_BLOCKED

    @staticmethod
    def _basic_identity(identity):
        identities._validate(identity, datetime.now(timezone.utc))
        if any(value is not None for value in (identity.brand_id, identity.application_id, identity.task_id)):
            raise ConnectionError("此连接只接受基础设备身份，不接受业务执行授权。")

    def connect(self):
        """Persist the proof before returning its public approval URL."""
        self._open()
        if self._blocked:
            self._status = self._blocked
            return None
        if self._identity is not None:
            return None
        try:
            if self._pending is None:
                self._pending = begin_binding("Windows员工机", runtime_version=VERSION)
            if not self._pending_saved:
                pending_store.save_pending_binding(self._directory, self._pending)
                self._pending_saved = True
            self._status = "请在公司登录页面确认此设备，客户端会继续使用原绑定请求。"
            return self._pending.approval_url
        except Exception:
            # A storage failure may have happened after replacement. Restore
            # its exact proof before any later request can create another one.
            try:
                if (self._directory / pending_store._FILENAME).exists():
                    restored = pending_store.load_pending_binding(self._directory)
                    if self._pending is not None and restored != self._pending:
                        raise ConnectionError("原绑定记录不一致。")
                    self._pending = restored
                    self._pending_saved = True
            except Exception:
                self._blocked = _STORAGE_BLOCKED
            self._status = "无法安全保存绑定请求；原记录已保留，未开始设备绑定。"
            return None

    def tick(self):
        self._open()
        if self._blocked:
            return self._blocked
        if self._pending is not None:
            try:
                if not self._pending_saved:
                    pending_store.save_pending_binding(self._directory, self._pending)
                    self._pending_saved = True
                candidate = self._client.redeem(self._pending, self._pending.runtime_version)
                self._basic_identity(candidate)
                if self._identity is not None and candidate != self._identity:
                    self._blocked = "已保存身份与原绑定结果不一致；两份记录均已保留，请核实后重新绑定。"
                    return self._blocked
                identities.save_device_identity(self._directory, candidate)
                self._identity = candidate
                pending_store.remove_pending_binding(self._directory)
                self._pending = None
                self._pending_saved = False
            except DeviceBindingNotReady:
                self._status = "等待本人在公司登录页面确认设备；原绑定请求保持不变。"
                return self._status
            except Exception:
                self._online = False
                self._last_heartbeat = None
                self._status = "绑定暂未完成或身份未能安全保存；原请求已保留，将使用同一证明继续。"
                return self._status
        if self._identity is None:
            return self._status
        if self._identity.expires_at <= datetime.now(timezone.utc):
            self._online = False
            self._last_heartbeat = None
            self._status = "设备登录已到期；身份记录已保留，请核实后重新绑定。"
            return self._status
        try:
            self._basic_identity(self._identity)
            resource = self._client.read_status(self._identity)
            if resource["runtime_version"] != VERSION:
                self._online = False
                self._last_heartbeat = None
                self._status = "客户端版本已变化，请重新绑定设备；原身份记录已保留。"
                return self._status
            if resource["state"] in ("REVOKED", "QUARANTINED"):
                self._online = False
                self._last_heartbeat = None
                self._status = "设备授权已停用或待核实；身份记录已保留，请核实权限后重新绑定。"
                return self._status
            current = time.monotonic()
            if (self._online and resource["state"] == "READY" and self._last_heartbeat is not None and
                    current - self._last_heartbeat < _HEARTBEAT_INTERVAL):
                return self._status
            body = {"resource_generation": self._identity.resource_generation,
                    "expected_revision": resource["revision"], "event_id": uuid.uuid4().hex,
                    "runtime_version": VERSION, "observed_at": datetime.now(timezone.utc).isoformat()}
            heartbeat = self._client.heartbeat(self._identity, body)
            if heartbeat["state"] != "READY":
                self._online = False
                self._last_heartbeat = None
                self._status = "设备心跳尚未就绪；身份记录已保留，请稍后核实连接。"
                return self._status
            self._online = True
            self._last_heartbeat = time.monotonic()
            self._status = "已连接上海 SIT"
            return self._status
        except Exception:
            self._online = False
            self._last_heartbeat = None
            self._status = _NETWORK_BLOCKED
            return self._status

    def review_computer_suffix(self):
        return self._identity.resource_id[-6:] if self.current_binding() else ""

    def current_binding(self):
        self._open()
        if self._online and self._identity and not self._blocked and self._pending is None:
            self._basic_identity(self._identity)
            from review_startup import binding_id
            return binding_id(self._identity)
        return None

    def take_review(self, binding):
        if not binding or self.current_binding() != binding:
            raise ConnectionError("请先核实本机绑定。")
        self.review_grant = None
        cache = BoundReview(self._directory, binding)
        resume = cache.restore()
        if resume:
            self.review_grant = cache
            return resume
        offer = self._client.take_review(self._identity)
        if offer is None:
            return None
        url, proof, execution_id = offer
        # Core may safely reassign the same execution with a fresh challenge.
        # A repeated response to the original poll must never launch it twice.
        if self.current_binding() != binding or self._lock_file is None:
            raise ConnectionError("设备绑定已变化，请核对任务状态。")
        if not _valid_proof(proof):
            raise ConnectionError("启动授权无效。")
        digest = sha256((execution_id + "\0" + _proof_digest(proof)).encode("ascii")).hexdigest()
        directory = _reject_reparse(self._directory / "review-starts")
        directory.mkdir(exist_ok=True)
        marker = _reject_reparse(directory / digest)
        with marker.open("xb") as stream:
            stream.write(b"1")
            stream.flush()
            os.fsync(stream.fileno())
        from review_link import validate_dispatch_link
        if validate_dispatch_link(url)['application_id'] in MANAGED_APPS:
            cache.remember(url, proof, execution_id)
            self.review_grant = cache
        return url, proof

    def disable_reviews(self):
        if self._identity and not self._blocked:
            self._client.disable_reviews(self._identity)

    def reset(self):
        """Only an explicit user action may remove these two owned records."""
        self._open()
        self._online = False
        self._last_heartbeat = None
        try:
            identities.remove_device_identity(self._directory)
            self._identity = None
            pending_store.remove_pending_binding(self._directory)
            self._pending = None
            self._pending_saved = False
            self._blocked = None
            self._status = "已清除本机设备绑定，可重新连接上海 SIT；历史执行记录保持不变。"
        except Exception:
            self._blocked = "未能安全清除本机绑定；剩余记录已保留，请核实后重试。"
            raise ConnectionError(self._blocked) from None

    def close(self):
        if self._lock_file is not None:
            stream, self._lock_file = self._lock_file, None
            try:
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            finally:
                stream.close()
        self._closed = True
