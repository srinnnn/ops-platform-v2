"""Current-user Windows DPAPI storage for an already-issued device identity.

This module neither enrolls a device nor grants permissions. The caller must
first create the data directory through private_data.ensure_private_data_dir.
"""
import ctypes
from ctypes import wintypes
from dataclasses import dataclass, field, fields
from datetime import datetime, timezone
import json
import os
import re
import stat
import uuid

from browser_control import _reject_reparse
from private_data import ensure_private_data_dir

SIT_ORIGIN = "https://rscsiyu-sit.baozun.com"
_FILENAME = "device-identity.dpapi"
_HEADER = b"OPS-DEVICE-IDENTITY-1\x00"
_ENTROPY = b"ops-platform/employee-agent/device-identity/v1"
_LIMIT = 65536
_ERROR = "无法安全保存或读取设备身份，请重新核实设备绑定。"


class DeviceIdentityError(RuntimeError):
    """A deliberately non-sensitive failure; never contains identity contents."""


class ExpiredDeviceIdentity(DeviceIdentityError):
    """Structurally valid, expired basic identity. Never return its credentials."""


@dataclass(frozen=True)
class DeviceIdentity:
    origin: str
    resource_id: str
    resource_generation: int
    employee_id: str
    brand_id: str | None
    application_id: str | None
    task_id: str | None
    expires_at: datetime
    device_bearer: str = field(repr=False)


def _aware(value):
    return isinstance(value, datetime) and value.tzinfo is not None and value.utcoffset() is not None


def _validate(identity, now):
    if type(identity) is not DeviceIdentity or type(identity.origin) is not str or identity.origin != SIT_ORIGIN:
        raise DeviceIdentityError(_ERROR)
    for name in ("resource_id", "employee_id"):
        value = getattr(identity, name)
        if type(value) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
            raise DeviceIdentityError(_ERROR)
    # All-null is a basic device connection, never an implied execution grant.
    scope = (identity.brand_id, identity.application_id, identity.task_id)
    if not all(value is None for value in scope):
        if any(type(value) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) for value in scope):
            raise DeviceIdentityError(_ERROR)
    if type(identity.resource_generation) is not int or identity.resource_generation <= 0:
        raise DeviceIdentityError(_ERROR)
    if not _aware(identity.expires_at) or not _aware(now):
        raise DeviceIdentityError(_ERROR)
    if type(identity.device_bearer) is not str or not re.fullmatch(r"[A-Za-z0-9._~+/=-]{1,8192}", identity.device_bearer):
        raise DeviceIdentityError(_ERROR)
    if identity.expires_at <= now:
        if all(value is None for value in scope):
            raise ExpiredDeviceIdentity(_ERROR)
        raise DeviceIdentityError(_ERROR)


def _clock(value):
    return datetime.now(timezone.utc) if value is None else value


def _require_windows():
    if os.name != "nt":
        raise DeviceIdentityError("设备身份存储仅支持 Windows，已停止操作。")


def _dpapi(value, *, decrypt=False):
    _require_windows()
    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]

    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    protect = crypt.CryptProtectData
    protect.argtypes = [ctypes.POINTER(Blob), wintypes.LPCWSTR, ctypes.POINTER(Blob),
                        wintypes.LPVOID, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(Blob)]
    protect.restype = wintypes.BOOL
    unprotect = crypt.CryptUnprotectData
    unprotect.argtypes = [ctypes.POINTER(Blob), wintypes.LPVOID, ctypes.POINTER(Blob),
                          wintypes.LPVOID, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(Blob)]
    unprotect.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [wintypes.HLOCAL]
    kernel.LocalFree.restype = wintypes.HLOCAL
    source_buffer = (ctypes.c_ubyte * len(value)).from_buffer_copy(value)
    entropy_buffer = (ctypes.c_ubyte * len(_ENTROPY)).from_buffer_copy(_ENTROPY)
    source = Blob(len(value), source_buffer)
    entropy = Blob(len(_ENTROPY), entropy_buffer)
    output = Blob()
    try:
        # UI_FORBIDDEN, without LOCAL_MACHINE: this is CurrentUser protection.
        ok = (unprotect(ctypes.byref(source), None, ctypes.byref(entropy), None, None, 1, ctypes.byref(output))
              if decrypt else protect(ctypes.byref(source), None, ctypes.byref(entropy), None, None, 1, ctypes.byref(output)))
        if not ok or not output.data or not 0 < output.size <= _LIMIT:
            raise DeviceIdentityError(_ERROR)
        return ctypes.string_at(output.data, output.size)
    finally:
        ctypes.memset(source_buffer, 0, len(value))
        if output.data:
            ctypes.memset(output.data, 0, output.size)
            kernel.LocalFree(ctypes.cast(output.data, wintypes.HLOCAL))


def _path(data_dir):
    _require_windows()
    directory = ensure_private_data_dir(data_dir, allow_create=False)
    path = _reject_reparse(directory / _FILENAME)
    _check_file(path)
    return path


def _check_file(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
            getattr(info, "st_file_attributes", 0) & 0x400):
        raise DeviceIdentityError(_ERROR)


def _no_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise DeviceIdentityError(_ERROR)
        result[key] = value
    return result


def save_device_identity(data_dir, identity, *, now=None):
    """Validate and atomically replace only this module's encrypted file."""
    _require_windows()
    temporary = None
    try:
        _validate(identity, _clock(now))
        path = _path(data_dir)
        payload = {item.name: getattr(identity, item.name) for item in fields(DeviceIdentity)}
        payload["expires_at"] = identity.expires_at.astimezone(timezone.utc).isoformat()
        encrypted = _HEADER + _dpapi(json.dumps(payload, ensure_ascii=True).encode("utf-8"))
        temporary = path.with_name(".device-identity-" + uuid.uuid4().hex + ".tmp")
        # Only ciphertext ever reaches the temporary file.
        with temporary.open("xb") as stream:
            stream.write(encrypted)
            stream.flush()
            os.fsync(stream.fileno())
        _path(data_dir)
        os.replace(temporary, path)
        temporary = None
    except Exception:
        raise DeviceIdentityError(_ERROR) from None
    finally:
        if temporary is not None:
            try:
                _check_file(temporary)
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def load_device_identity(data_dir, *, now=None):
    """Return the current valid identity; absence and invalidity fail closed."""
    _require_windows()
    try:
        path = _path(data_dir)
        with path.open("rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise DeviceIdentityError(_ERROR)
            ciphertext = stream.read(_LIMIT + 1)
        if not len(_HEADER) < len(ciphertext) <= _LIMIT or not ciphertext.startswith(_HEADER):
            raise DeviceIdentityError(_ERROR)
        payload = json.loads(_dpapi(ciphertext[len(_HEADER):], decrypt=True).decode("utf-8"),
                             object_pairs_hook=_no_duplicates)
        if type(payload) is not dict or set(payload) != {item.name for item in fields(DeviceIdentity)}:
            raise DeviceIdentityError(_ERROR)
        if type(payload["expires_at"]) is not str:
            raise DeviceIdentityError(_ERROR)
        payload["expires_at"] = datetime.fromisoformat(payload["expires_at"])
        identity = DeviceIdentity(**payload)
        _validate(identity, _clock(now))
        return identity
    except ExpiredDeviceIdentity:
        raise
    except Exception:
        raise DeviceIdentityError(_ERROR) from None


def remove_device_identity(data_dir):
    """Remove only the encrypted identity, preserving journals and directory."""
    _require_windows()
    try:
        _path(data_dir).unlink(missing_ok=True)
    except Exception:
        raise DeviceIdentityError(_ERROR) from None
