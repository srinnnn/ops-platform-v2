"""Protect the unchanged approval proof across restarts; never approve a device."""
import json
import os
import uuid

from browser_control import _reject_reparse
from device_identity import _check_file, _dpapi, _no_duplicates, _require_windows
from private_data import ensure_private_data_dir
from sit_device_client import PendingDeviceBinding, _pending

_FILENAME = "pending-device-binding.dpapi"
_HEADER = b"OPS-PENDING-DEVICE-1\x00"
_LIMIT = 65536
_ERROR = "无法安全恢复设备绑定，请保留当前记录并核实绑定状态。"


class PendingBindingStorageError(RuntimeError):
    pass


def _path(data_dir):
    directory = ensure_private_data_dir(data_dir, allow_create=False)
    path = _reject_reparse(directory / _FILENAME)
    _check_file(path)
    return path


def save_pending_binding(data_dir, pending):
    """Atomically replace only this module's ciphertext, with no new proof."""
    _require_windows()
    temporary = None
    try:
        _pending(pending)
        path = _path(data_dir)
        payload = {"proof": pending.proof, "challenge": pending.challenge, "approval_url": pending.approval_url,
                   "runtime_version": pending.runtime_version}
        ciphertext = _HEADER + _dpapi(json.dumps(payload, ensure_ascii=True).encode("utf-8"))
        temporary = path.with_name(".pending-device-binding-" + uuid.uuid4().hex + ".tmp")
        with temporary.open("xb") as stream:
            stream.write(ciphertext)
            stream.flush()
            os.fsync(stream.fileno())
        _path(data_dir)
        os.replace(temporary, path)
        temporary = None
    except Exception:
        raise PendingBindingStorageError(_ERROR) from None
    finally:
        if temporary is not None:
            try:
                _check_file(temporary)
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def load_pending_binding(data_dir):
    """Load precisely the same proof/approval URL; never generate a replacement."""
    _require_windows()
    try:
        path = _path(data_dir)
        with path.open("rb") as stream:
            info = os.fstat(stream.fileno())
            if info.st_nlink != 1:
                raise PendingBindingStorageError(_ERROR)
            ciphertext = stream.read(_LIMIT + 1)
        if not len(_HEADER) < len(ciphertext) <= _LIMIT or not ciphertext.startswith(_HEADER):
            raise PendingBindingStorageError(_ERROR)
        payload = json.loads(_dpapi(ciphertext[len(_HEADER):], decrypt=True).decode("utf-8"),
                             object_pairs_hook=_no_duplicates)
        if type(payload) is not dict or set(payload) != {"proof", "challenge", "approval_url", "runtime_version"}:
            raise PendingBindingStorageError(_ERROR)
        pending = PendingDeviceBinding(**payload)
        _pending(pending)
        return pending
    except Exception:
        raise PendingBindingStorageError(_ERROR) from None


def remove_pending_binding(data_dir):
    """Remove only this proof record; preserve identity, journals and directory."""
    _require_windows()
    try:
        _path(data_dir).unlink(missing_ok=True)
    except Exception:
        raise PendingBindingStorageError(_ERROR) from None
