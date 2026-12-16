"""Create a private per-user data directory without changing existing ACLs."""
import base64
import ctypes
from ctypes import wintypes
import json
import os
import subprocess
from pathlib import Path

from browser_control import _reject_reparse

_ACL_SCRIPT = r'''
$ErrorActionPreference = 'Stop'
$path = $env:OPS_AGENT_PRIVATE_DIR
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
$chromeNetworkSid = 'S-1-15-3-1024-1653277547-598600573-1504598449-2187120098-1115546814-1860042162-2924348907-3700367812'
$browserProfiles = @('browser-profile')
if ($env:OPS_AGENT_DATA_MODE -eq 'P4_REVIEW') {
    $browserProfiles = @('e4df136a99874a164cf5910e8f8921c9\profile', 'ac21743329a6a4f80f7be4438c19c5ef\profile')
} elseif ($env:OPS_AGENT_DATA_MODE -ne 'BASE') { throw 'INVALID_DATA_MODE' }
if ($env:OPS_AGENT_ACL_MODE -eq 'CREATE') {
    if (Test-Path -LiteralPath $path) { throw 'DATA_DIRECTORY_ALREADY_EXISTS' }
    $security = New-Object System.Security.AccessControl.DirectorySecurity
    $security.SetOwner($sid)
    $security.SetAccessRuleProtection($true, $false)
    foreach ($name in $allowed) {
        $who = New-Object System.Security.Principal.SecurityIdentifier($name)
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $who, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        [void]$security.AddAccessRule($rule)
    }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OpsAgentPrivateDirectory {
    [StructLayout(LayoutKind.Sequential)] public struct SecurityAttributes {
        public int length; public IntPtr descriptor; public int inheritHandle;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
}
'@
    $bytes = $security.GetSecurityDescriptorBinaryForm()
    $pin = [Runtime.InteropServices.GCHandle]::Alloc($bytes, [Runtime.InteropServices.GCHandleType]::Pinned)
    try {
        $attributes = New-Object OpsAgentPrivateDirectory+SecurityAttributes
        $attributes.length = [Runtime.InteropServices.Marshal]::SizeOf($attributes)
        $attributes.descriptor = $pin.AddrOfPinnedObject()
        if (-not [OpsAgentPrivateDirectory]::CreateDirectoryW($path, [ref]$attributes)) { throw 'PRIVATE_DIRECTORY_CREATE_FAILED' }
    } finally { $pin.Free() }
} elseif ($env:OPS_AGENT_ACL_MODE -ne 'VERIFY') { throw 'INVALID_MODE' }
$acl = [System.IO.Directory]::GetAccessControl($path)
if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'UNSAFE_DATA_DIRECTORY' }
$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne 3) { throw 'UNSAFE_DATA_DIRECTORY' }
foreach ($rule in $rules) {
    if ($rule.IdentityReference.Value -notin $allowed -or $rule.IsInherited -or
        $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
        ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
        $rule.InheritanceFlags -ne ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit) -or
        $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) { throw 'UNSAFE_DATA_DIRECTORY' }
}
foreach ($name in $allowed) { if (@($rules | Where-Object { $_.IdentityReference.Value -eq $name }).Count -ne 1) { throw 'UNSAFE_DATA_DIRECTORY' } }
$networkRoots = @($browserProfiles | ForEach-Object { $prefix = $_; @('Cache','Network','Safe Browsing Network','Shared Dictionary') | ForEach-Object { $prefix + '\Default\' + $_ } })
function Check-Child([string]$entry) {
    $attrs = [System.IO.File]::GetAttributes($entry)
    if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'UNSAFE_DATA_DIRECTORY' }
    if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        $childAcl = [System.IO.Directory]::GetAccessControl($entry)
    } else {
        $childAcl = [System.IO.File]::GetAccessControl($entry)
    }
    if ($childAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'UNSAFE_DATA_DIRECTORY' }
    $childRules = @($childAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    if ($childAcl.AreAccessRulesProtected) { throw 'UNSAFE_DATA_DIRECTORY' }
    $relative = $entry.Substring($path.Length).TrimStart('\')
    $isDirectory = ($attrs -band [System.IO.FileAttributes]::Directory) -ne 0
    if ($env:OPS_AGENT_DATA_MODE -eq 'P4_REVIEW') {
        # Restored Chromium profiles keep the same restricted rules on the archived copy.
        $relative = $relative -creplace '^([a-f0-9]{32}\\profile)\.before-restore-[0-9]{4}-[0-9]{6}(?=\\)', '$1'
    }
    $networkRoot = @($networkRoots | Where-Object { $relative -eq $_ -or $relative.StartsWith($_ + '\', [StringComparison]::OrdinalIgnoreCase) })
    $capabilityRules = @($childRules | Where-Object { $_.IdentityReference.Value -eq $chromeNetworkSid })
    foreach ($rule in $childRules) {
        $who = $rule.IdentityReference.Value
        if ($who -in $allowed) {
            if (-not $rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or [int64]$rule.FileSystemRights -ne 2032127 -or $rule.PropagationFlags -ne 'None') { throw 'UNSAFE_DATA_DIRECTORY' }
            $expectedInheritance = if ($isDirectory) { 'ContainerInherit, ObjectInherit' } else { 'None' }
            if ($rule.InheritanceFlags.ToString() -ne $expectedInheritance) { throw 'UNSAFE_DATA_DIRECTORY' }
        } elseif ($who -eq $chromeNetworkSid) {
            if ($networkRoot.Count -ne 1 -or $rule.AccessControlType -ne 'Allow') { throw 'UNSAFE_DATA_DIRECTORY' }
            $atRoot = $relative -eq $networkRoot[0]
            if ($rule.IsInherited -eq $atRoot) { throw 'UNSAFE_DATA_DIRECTORY' }
            $direct = [int64]$rule.FileSystemRights -eq 1245631 -and $rule.InheritanceFlags -eq 'None' -and $rule.PropagationFlags -eq 'None'
            $inheritable = $isDirectory -and [int64]$rule.FileSystemRights -eq -536805376 -and $rule.InheritanceFlags.ToString() -eq 'ContainerInherit, ObjectInherit' -and $rule.PropagationFlags -eq 'InheritOnly'
            if (-not ($direct -or $inheritable)) { throw 'UNSAFE_DATA_DIRECTORY' }
        } elseif ($who -eq 'S-1-1-0') {
            $storageMatch = @($browserProfiles | Where-Object { $relative -match ('^' + [regex]::Escape($_) + '\\Default\\(Local Storage\\leveldb|Session Storage)\\[^\\]+$') })
            if ($isDirectory -or $storageMatch.Count -ne 1 -or
                $rule.IsInherited -or $rule.AccessControlType -ne 'Deny' -or [int64]$rule.FileSystemRights -ne 32 -or
                $rule.InheritanceFlags -ne 'None' -or $rule.PropagationFlags -ne 'None') { throw 'UNSAFE_DATA_DIRECTORY' }
        } else { throw 'UNSAFE_DATA_DIRECTORY' }
    }
    foreach ($name in $allowed) { if (@($childRules | Where-Object { $_.IdentityReference.Value -eq $name }).Count -ne 1) { throw 'UNSAFE_DATA_DIRECTORY' } }
    # A restored P4 cache can inherit only the three private rules until Chrome opens it.
    if ($networkRoot.Count -eq 1 -and ($env:OPS_AGENT_DATA_MODE -ne 'P4_REVIEW' -or $capabilityRules.Count -gt 0)) {
        $expectedCount = if ($isDirectory) { 2 } else { 1 }
        if ($capabilityRules.Count -ne $expectedCount -or @($capabilityRules | Where-Object { [int64]$_.FileSystemRights -eq 1245631 }).Count -ne 1 -or
            ($isDirectory -and @($capabilityRules | Where-Object { [int64]$_.FileSystemRights -eq -536805376 }).Count -ne 1)) { throw 'UNSAFE_DATA_DIRECTORY' }
    }
    if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        foreach ($child in [System.IO.Directory]::EnumerateFileSystemEntries($entry)) { Check-Child $child }
    }
}
foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($path)) { Check-Child $entry }
$sddl = $acl.GetSecurityDescriptorSddlForm(([System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner))
$out = @{owner_sid=$sid.Value; acl_sddl=$sddl} | ConvertTo-Json -Compress
[Console]::Out.Write($out)
'''

_MARKER = ".ops-agent-created.json"
_MARKER_VERSION = "OPS_AGENT_DATA_V2"


def _trusted_powershell():
    buffer = ctypes.create_unicode_buffer(32768)
    size = ctypes.windll.kernel32.GetSystemDirectoryW(buffer, len(buffer))
    if not size or size >= len(buffer):
        raise RuntimeError("无法定位系统安全检查程序")
    return str(Path(buffer.value) / "WindowsPowerShell" / "v1.0" / "powershell.exe")


def directory_identity(path):
    class FileTime(ctypes.Structure):
        _fields_ = [("low", wintypes.DWORD), ("high", wintypes.DWORD)]
    class FileInformation(ctypes.Structure):
        _fields_ = [("attributes", wintypes.DWORD), ("created", FileTime), ("accessed", FileTime),
                    ("modified", FileTime), ("volume", wintypes.DWORD), ("size_high", wintypes.DWORD),
                    ("size_low", wintypes.DWORD), ("links", wintypes.DWORD),
                    ("index_high", wintypes.DWORD), ("index_low", wintypes.DWORD)]
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                   wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.GetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.POINTER(FileInformation)]
    kernel.GetFileInformationByHandle.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.CreateFileW(str(path), 0x80, 0x7, None, 3, 0x02200000, None)
    if handle == ctypes.c_void_p(-1).value:
        raise RuntimeError("无法确认数据目录身份")
    try:
        info = FileInformation()
        if not kernel.GetFileInformationByHandle(handle, ctypes.byref(info)) or info.attributes & 0x400:
            raise RuntimeError("无法确认数据目录身份")
        return f"{info.volume:08x}:{info.index_high:08x}{info.index_low:08x}"
    finally:
        kernel.CloseHandle(handle)


def reject_linked_children(data):
    pending = [Path(data)]
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                info = entry.stat(follow_symlinks=False)
                if entry.is_symlink() or getattr(info, "st_file_attributes", 0) & 0x400:
                    raise RuntimeError("数据目录包含不安全链接")
                if entry.is_dir(follow_symlinks=False):
                    pending.append(Path(entry.path))
                elif not entry.is_file(follow_symlinks=False) or Path(entry.path).stat(follow_symlinks=False).st_nlink != 1:
                    raise RuntimeError("数据目录包含不安全文件")


def ensure_private_data_dir(data, allow_create=True, *, review_profiles=False, acl_timeout=60):
    if type(review_profiles) is not bool:
        raise ValueError("无效的客户端数据范围")
    data = _reject_reparse(Path(data))
    existing = data.exists()
    if not existing and not allow_create:
        raise RuntimeError("客户端数据目录不存在，已停止使用")
    recorded = None
    marker = data / _MARKER
    if existing:
        if not data.is_dir():
            raise RuntimeError("数据目录已存在，无法确认归属")
        reject_linked_children(data)
        try:
            if not marker.is_file() or marker.stat().st_nlink != 1 or marker.stat().st_size > 8192:
                raise ValueError("invalid marker")
            recorded = json.loads(marker.read_text(encoding="utf-8"))
            expected = {"marker", "owner_sid", "acl_sddl", "directory_id"} | ({"data_mode"} if review_profiles else set())
            if set(recorded) != expected or recorded["marker"] != _MARKER_VERSION or review_profiles and recorded["data_mode"] != "P4_REVIEW":
                raise ValueError("invalid marker")
        except (OSError, ValueError, TypeError):
            raise RuntimeError("已有数据目录的归属无法确认，已停止启动") from None
    parent = _reject_reparse(data.parent)
    parent.mkdir(parents=True, exist_ok=True)
    _reject_reparse(parent)
    env = dict(os.environ, OPS_AGENT_PRIVATE_DIR=str(data), OPS_AGENT_ACL_MODE="VERIFY" if existing else "CREATE",
               OPS_AGENT_DATA_MODE="P4_REVIEW" if review_profiles else "BASE")
    encoded = base64.b64encode(_ACL_SCRIPT.encode("utf-16le")).decode("ascii")
    try:
        result = subprocess.run([_trusted_powershell(), "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                                env=env, capture_output=True, timeout=acl_timeout, creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.TimeoutExpired:
        raise RuntimeError("客户端数据目录安全检查超时，已停止使用") from None
    if result.returncode != 0:
        raise RuntimeError("无法确认客户端数据目录安全，已停止启动")
    _reject_reparse(data)
    if not data.is_dir():
        raise RuntimeError("无法确认客户端数据目录安全，已停止启动")
    identity = directory_identity(data)
    reject_linked_children(data)
    try:
        verified = json.loads(result.stdout.decode("utf-8"))
        if set(verified) != {"owner_sid", "acl_sddl"} or not all(isinstance(verified[k], str) and verified[k] for k in verified):
            raise ValueError("invalid acl result")
        if existing:
            if recorded["owner_sid"] != verified["owner_sid"] or recorded["acl_sddl"] != verified["acl_sddl"] or recorded["directory_id"] != identity:
                raise ValueError("ownership or acl changed")
        else:
            record = dict(verified, marker=_MARKER_VERSION, directory_id=identity,
                          **({"data_mode": "P4_REVIEW"} if review_profiles else {}))
            with marker.open("x", encoding="utf-8") as file:
                json.dump(record, file, ensure_ascii=True, sort_keys=True)
                file.flush()
                os.fsync(file.fileno())
    except (OSError, ValueError, TypeError, UnicodeError):
        raise RuntimeError("客户端数据目录归属或权限无法确认，已停止启动") from None
    return data
