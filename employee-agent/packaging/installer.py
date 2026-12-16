"""Per-user installation helper; only manages its own unchanged executable."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import winreg
import subprocess
import re
import ctypes
from contextlib import contextmanager

APP = "agent.exe"


class PreparationError(RuntimeError):
    messages = {
        41: '采集组件未能启动',
        42: '无法确认本机资料目录的归属和权限',
        43: '采集资源校验或准备失败',
        44: '已有的采集入口与当前程序不一致或无法读取',
        45: '专用浏览器或采集扩展未能就绪',
        46: '采集配置不一致或无法保存',
        47: '采集入口登记失败',
        48: '采集准备超时',
        49: '采集准备意外退出',
    }

    def __init__(self, code):
        self.code = code if code in self.messages else 49
        super().__init__(f'安装未完成，{self.messages[self.code]}。请联系管理员核对（{self.code}）。')
MARKER = "installation.json"
UPGRADE = "upgrade-pending.json"
UNINSTALL = "uninstall-pending.json"


def notify_protocol_associations():
    """Publish a verified handler change to the current user's Windows Shell."""
    notify = ctypes.WinDLL('shell32').SHChangeNotify
    notify.argtypes = (ctypes.c_long, ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p)
    notify.restype = None
    notify(0x08000000, 0, None, None)  # SHCNE_ASSOCCHANGED / SHCNF_IDLIST.


class WindowsReviewProtocolRegistry:
    """Own only the exact per-user handler for this verified installation."""
    key = r"Software\Classes\ops-p4-review"

    def __init__(self, root):
        self.root = checked(root)
        target = str(self.root / APP)
        if any(c in target for c in ('"', '\r', '\n', '\x00')):
            raise ValueError("客户端协议路径无效")
        self.layout = {
            '': {'': 'URL:OPS AF/HCO Review', 'URL Protocol': '',
                 'PublisherMarker': 'OpsPlatformEmployeeAgent-review-v1', 'Executable': target},
            r'\shell': {}, r'\shell\open': {},
            r'\shell\open\command': {'': '"' + target + '" --review-url "%1"'},
        }

    def assert_owned(self):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key):
                pass
        except FileNotFoundError:
            return False
        for suffix, expected in self.layout.items():
            try:
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key + suffix) as key:
                    subcount, count, _ = winreg.QueryInfoKey(key)
                    actual = {winreg.EnumValue(key, i)[0]: winreg.EnumValue(key, i)[1:]
                              for i in range(count)}
                    children = {winreg.EnumKey(key, i) for i in range(subcount)}
                    wanted = {'shell'} if suffix == '' else {'open'} if suffix == r'\shell' else {'command'} if suffix == r'\shell\open' else set()
                    if actual != {name: (value, winreg.REG_SZ) for name, value in expected.items()} or children != wanted:
                        raise RuntimeError("客户端协议入口已更改，已保留原设置")
            except FileNotFoundError as exc:
                raise RuntimeError("客户端协议入口不完整，已保留原设置") from exc
        return True

    def register(self):
        target = self.root / APP
        from client_layout import registration_hash
        if not target.is_file() or target.stat().st_nlink != 1 or digest(target) != registration_hash(self.root):
            raise RuntimeError("客户端安装尚未确认，未登记协议入口")
        if self.assert_owned():
            return
        # Recheck the newly opened key before writing: an intervening foreign
        # registration must be retained rather than overwritten.
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, self.key) as key:
            if winreg.QueryInfoKey(key)[:2] != (0, 0):
                raise RuntimeError("客户端协议入口已被占用，已保留原设置")
            for name, value in self.layout[''].items():
                winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
        for suffix, values in list(self.layout.items())[1:]:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, self.key + suffix) as key:
                for name, value in values.items():
                    winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
        self.assert_owned()
        notify_protocol_associations()

    def unregister(self):
        if not self.assert_owned():
            return
        for suffix in reversed(self.layout):
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, self.key + suffix)
        notify_protocol_associations()


class WindowsUninstallRegistry:
    """Only the current user's product entry; no machine-wide changes."""
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpsPlatformEmployeeAgent"

    def __init__(self, root=None):
        self.protocol = WindowsReviewProtocolRegistry(root) if root is not None else None

    def register(self, uninstaller):
        self.assert_owned()
        try:
            existing = winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key)
        except FileNotFoundError:
            existing = None
        if existing is not None:
            with existing:
                try:
                    owner, _ = winreg.QueryValueEx(existing, "PublisherMarker")
                except FileNotFoundError as exc:
                    raise RuntimeError("系统卸载入口不属于本程序，已保留") from exc
                if owner != "OpsPlatformEmployeeAgent-v1":
                    raise RuntimeError("系统卸载入口不属于本程序，已保留")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, self.key) as key:
            winreg.SetValueEx(key, "PublisherMarker", 0, winreg.REG_SZ, "OpsPlatformEmployeeAgent-v1")
            winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, "OPS 员工机客户端")
            winreg.SetValueEx(key, "UninstallString", 0, winreg.REG_SZ,
                              subprocess.list2cmdline([str(uninstaller), "uninstall"]))
            winreg.SetValueEx(key, "NoModify", 0, winreg.REG_DWORD, 1)
            winreg.SetValueEx(key, "NoRepair", 0, winreg.REG_DWORD, 1)
        if self.protocol is not None:
            self.protocol.register()

    def assert_owned(self):
        if self.protocol is not None:
            self.protocol.assert_owned()
        try:
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key)
        except FileNotFoundError:
            return
        with key:
            try:
                owner, _ = winreg.QueryValueEx(key, "PublisherMarker")
            except FileNotFoundError as exc:
                raise RuntimeError("系统卸载入口不属于本程序，已保留") from exc
            if owner != "OpsPlatformEmployeeAgent-v1":
                raise RuntimeError("系统卸载入口不属于本程序，已保留")
    def unregister(self):
        self.assert_owned()
        if self.protocol is not None:
            from review_startup import Startup
            Startup(self.protocol.root / APP).disable()
            self.protocol.unregister()
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, self.key)
        except FileNotFoundError:
            pass


def reject_links(path):
    path = Path(path)
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return
    if path.is_symlink() or getattr(stat, "st_file_attributes", 0) & 0x400 or stat.st_nlink != 1:
        raise RuntimeError("升级记录或备份存在链接，已保留")


def publish_new(path, contents):
    """Publish a fully flushed owned file without replacing existing data."""
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
            temporary = Path(out.name)
            out.write(contents)
            out.flush()
            os.fsync(out.fileno())
        # Windows rename is atomic on the same volume and refuses an existing
        # destination; unlike hard-link publication it leaves no second link
        # if the process stops immediately after the rename.
        os.rename(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def register_system_entry(root, installer, registry):
    """Preserve uninstaller on removal: Windows cannot delete the running executable."""
    installer = Path(installer)
    if not installer.is_file() or installer.is_symlink():
        raise ValueError("卸载程序不可用")
    cache = checked(root).parent / ("uninstaller-" + digest(installer) + ".exe")
    reject_links(cache)
    if cache.is_symlink():
        raise ValueError("卸载程序不能是链接")
    if cache.exists():
        if not cache.is_file() or digest(cache) != digest(installer):
            raise RuntimeError("已有不同卸载程序，已保留")
    else:
        # Never leave a truncated cache under its final hash after interruption.
        temporary = None
        try:
            with installer.open("rb") as src, tempfile.NamedTemporaryFile(dir=cache.parent, delete=False) as out:
                temporary = Path(out.name)
                shutil.copyfileobj(src, out)
                out.flush()
                os.fsync(out.fileno())
            if cache.name != "uninstaller-" + digest(temporary) + ".exe":
                raise RuntimeError("卸载程序复制校验失败")
            os.rename(temporary, cache)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
    registry.register(cache)


def recover_upgrade(root):
    root = checked(root)
    journal = root / UPGRADE
    reject_links(journal)
    if not journal.exists():
        return
    record = json.loads(journal.read_text(encoding="utf-8"))
    if set(record) != {"old", "new"} or any(not isinstance(record[k], str) or not re.fullmatch(r"[0-9a-f]{64}", record[k]) for k in record):
        raise RuntimeError("升级记录损坏，已保留文件")
    target, marker, backup = root / APP, root / MARKER, root / ("agent.previous." + record["old"] + ".exe")
    if not marker.is_file() or installed_hash(root) not in (record["old"], record["new"]):
        raise RuntimeError("升级中的安装记录已更改，已保留文件")
    reject_links(backup)
    if not backup.is_file() or digest(backup) != record["old"]:
        raise RuntimeError("升级备份不匹配，已保留文件")
    if target.exists() and (not target.is_file() or digest(target) not in (record["old"], record["new"])):
        raise RuntimeError("升级中的客户端已更改，已保留文件")
    if not target.exists() or digest(target) != record["old"]:
        with backup.open("rb") as src, tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            shutil.copyfileobj(src, tmp)
            restore = Path(tmp.name)
        os.replace(restore, target)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, delete=False) as tmp:
        json.dump({"name": APP, "sha256": record["old"]}, tmp)
        mark_tmp = Path(tmp.name)
    os.replace(mark_tmp, marker)
    journal.unlink()


def upgrade(source, root):
    root = checked(root)
    recover_upgrade(root)
    target, marker = root / APP, root / MARKER
    old = installed_hash(root)
    if not target.is_file() or digest(target) != old:
        raise RuntimeError("客户端已更改，已保留文件")
    source = Path(source)
    if not source.is_file() or source.is_symlink():
        raise ValueError("客户端安装文件不可用")
    new = digest(source)
    review = review_release(source)
    if new == old:
        stage_review_release(source, root, review)
        return "已安装"
    stage_review_release(source, root, review)
    backup = root / ("agent.previous." + old + ".exe")
    reject_links(backup)
    if backup.exists():
        if not backup.is_file() or backup.is_symlink() or digest(backup) != old:
            raise RuntimeError("升级备份不匹配，已保留文件")
    else:
        with target.open("rb") as src:
            publish_new(backup, src.read())
    if digest(backup) != old:
        raise RuntimeError("升级备份校验失败")
    reject_links(root / UPGRADE)
    publish_new(root / UPGRADE, json.dumps({"old": old, "new": new}).encode("utf-8"))
    try:
        with source.open("rb") as src, tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            shutil.copyfileobj(src, tmp)
            tmp.flush(); os.fsync(tmp.fileno())
            staged = Path(tmp.name)
        if digest(staged) != new:
            raise RuntimeError("新版本校验失败")
        os.replace(staged, target)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, delete=False) as tmp:
            json.dump({"name": APP, "sha256": new}, tmp)
            tmp.flush(); os.fsync(tmp.fileno())
            mark_tmp = Path(tmp.name)
        os.replace(mark_tmp, marker)
        (root / UPGRADE).unlink()
    except Exception:
        recover_upgrade(root)
        raise
    return "升级完成"


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def checked(root):
    root = Path(root)
    if not root.is_absolute():
        raise ValueError("安装目录必须是本机的普通绝对路径")
    for path in (root / APP, root / MARKER, root, *root.parents):
        if path.is_symlink() or (path.exists() and getattr(path.lstat(), "st_file_attributes", 0) & 0x400):
            raise ValueError("安装文件不能是链接")
    return root


def installed_hash(root):
    marker = root / MARKER
    try:
        record = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError("安装记录不存在或损坏，已保留文件") from exc
    if set(record) != {"name", "sha256"} or record["name"] != APP or not isinstance(record["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
        raise RuntimeError("安装记录无效，已保留文件")
    return record["sha256"]


def review_release(source):
    """Optional multi-file extension; legacy single-executable inputs are unchanged."""
    value = _review_release_record(source)
    if value is not None:
        from review_payload import DIRECTORY, payload_slot, verify_payload
        verify_payload(Path(source).parent / DIRECTORY / payload_slot(value['payload_sha256']), value['payload_sha256'])
    return value


def _review_release_record(source):
    record = Path(source).parent / 'review-release.json'
    reject_links(record)
    if not record.exists():
        return None
    value = json.loads(record.read_text(encoding='utf-8'))
    if set(value) != {'format_version', 'agent_sha256', 'payload_sha256'} or value['format_version'] != 1 or \
            any(not isinstance(value[k], str) or not re.fullmatch('[a-f0-9]{64}', value[k]) for k in ('agent_sha256', 'payload_sha256')) or \
            digest(Path(source)) != value['agent_sha256']:
        raise RuntimeError('配套运行环境记录不符，已停止安装')
    return value


def stage_review_release(source, root, record):
    if record is None:
        return
    from review_payload import DIRECTORY, payload_slot, stage_payload
    slot = payload_slot(record['payload_sha256'])
    stage_payload(Path(source).parent / DIRECTORY / slot,
                  root / DIRECTORY / slot, record['payload_sha256'])


def launch_installed(root):
    """Start only the verified installed payload, without modifying user data."""
    root = checked(root)
    for name in (UPGRADE, UNINSTALL):
        reject_links(root / name)
        if (root / name).exists():
            raise RuntimeError("安装或卸载尚未完成，请先核实原操作。")
    target = root / APP
    if not target.is_file() or target.stat().st_nlink != 1 or digest(target) != installed_hash(root):
        raise RuntimeError("客户端安装记录不匹配，请先安装或核实原操作。")
    return subprocess.Popen([str(target)], cwd=str(root), close_fds=True)


def install(source, root):
    root = checked(root)
    source = Path(source)
    if not source.is_file() or source.is_symlink():
        raise ValueError("客户端安装文件不可用")
    source_hash = digest(source)
    review = review_release(source)
    root.mkdir(parents=True, exist_ok=True)
    target, marker = root / APP, root / MARKER
    if target.exists() or marker.exists():
        if target.is_file() and marker.is_file() and installed_hash(root) == digest(target) == source_hash:
            stage_review_release(source, root, review)
            return "已安装"
        raise RuntimeError("安装位置已有不同文件，已保留原文件")
    created = False
    try:
        stage_review_release(source, root, review)
        with source.open("rb") as inp, target.open("xb") as out:
            created = True
            shutil.copyfileobj(inp, out)
        if digest(target) != source_hash:
            raise RuntimeError("安装文件校验失败")
        with marker.open("x", encoding="utf-8") as file:
            json.dump({"name": APP, "sha256": source_hash}, file)
    except Exception:
        if created and target.is_file() and not target.is_symlink():
            target.unlink()
        raise
    return "安装完成"


def uninstall(root, registry=None):
    root = checked(root)
    if registry is not None:
        registry.assert_owned()
    recover_upgrade(root)
    target, marker, pending = root / APP, root / MARKER, root / UNINSTALL
    reject_links(pending)
    if pending.exists():
        try:
            record = json.loads(pending.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise RuntimeError("卸载记录损坏，已保留文件") from exc
        if set(record) != {"sha256"} or not isinstance(record["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
            raise RuntimeError("卸载记录无效，已保留文件")
        expected = record["sha256"]
        if marker.exists() and installed_hash(root) != expected:
            raise RuntimeError("安装记录已更改，已保留文件")
    else:
        expected = installed_hash(root)
        if not target.is_file() or digest(target) != expected:
            raise RuntimeError("客户端已更改或丢失，已保留文件")
        publish_new(pending, json.dumps({"sha256": expected}).encode("utf-8"))
    if target.exists():
        if not target.is_file() or digest(target) != expected:
            raise RuntimeError("客户端已更改，已保留文件")
        target.unlink()
    if marker.exists():
        marker.unlink()
    if registry is not None:
        registry.unregister()
    pending.unlink()
    return "卸载完成，个人数据已保留"


_recover_single = recover_upgrade
_install_single = install
_upgrade_single = upgrade
_uninstall_single = uninstall
_installed_hash_single = installed_hash


def installed_hash(root):
    from client_layout import read_record,validate_layout,verify_layout
    try:value=read_record(Path(root)/MARKER)
    except (OSError,ValueError) as exc:raise RuntimeError("安装记录不存在或损坏，已保留文件") from exc
    if isinstance(value,dict) and 'files' in value:
        validate_layout(value);verify_layout(Path(root),value)
        return value['sha256']
    return _installed_hash_single(root)


def recover_upgrade(root):
    from client_layout import recover_upgrade as recover
    return recover(Path(root))


def install(source,root):
    from client_layout import PAYLOAD,apply_layout
    source=Path(source)
    if source.is_dir() and (source/PAYLOAD).exists():return apply_layout(source,Path(root))
    if (source.parent/PAYLOAD).exists():
        review=_review_release_record(source)
        if review is None:raise RuntimeError('AF/HCO配套运行环境缺失')
        stage_review_release(source,root,review)
        return apply_layout(source.parent,Path(root))
    return _install_single(source,root)


def upgrade(source,root):
    from client_layout import PAYLOAD,apply_layout
    source=Path(source)
    if source.is_dir() and (source/PAYLOAD).exists():return apply_layout(source,Path(root),upgrade_existing=True)
    if (source.parent/PAYLOAD).exists():
        review=_review_release_record(source)
        if review is None:raise RuntimeError('AF/HCO配套运行环境缺失')
        stage_review_release(source,root,review)
        return apply_layout(source.parent,Path(root),upgrade_existing=True)
    return _upgrade_single(source,root)


SHORTCUT_NAME = 'OPS 员工机客户端.lnk'


def _shell_folder(folder_id):
    path = ctypes.create_unicode_buffer(260)
    if ctypes.WinDLL('shell32').SHGetFolderPathW(None, folder_id, None, 0, path) != 0 or not Path(path.value).is_absolute():
        raise OSError('无法读取当前用户目录')
    return Path(path.value)


_SHORTCUT_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$path = $env:OPS_LINK_PATH
$target = $env:OPS_LINK_TARGET
$marker = 'OpsPlatformAgent Desktop v1'
$shell = New-Object -ComObject WScript.Shell
function Test-OwnedShortcut($file) {
    $link = $shell.CreateShortcut($file)
    return ($link.TargetPath -eq $target -and !$link.Arguments -and $link.Description -ceq $marker)
}
if ([IO.File]::Exists($path)) {
    if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -or !(Test-OwnedShortcut $path)) { exit 2 }
    if ($env:OPS_LINK_ACTION -eq 'remove') { [IO.File]::Delete($path) }
} elseif ($env:OPS_LINK_ACTION -eq 'create') {
    $temp = [IO.Path]::Combine([IO.Path]::GetDirectoryName($path), [guid]::NewGuid().ToString() + '.lnk')
    try {
        $link = $shell.CreateShortcut($temp)
        $link.TargetPath = $target
        $link.WorkingDirectory = [IO.Path]::GetDirectoryName($target)
        $link.Description = $marker
        $link.Save()
        if (!(Test-OwnedShortcut $temp)) { exit 1 }
        [IO.File]::Move($temp, $path)
    } finally { [IO.File]::Delete($temp) }
}
"""


def _desktop_result(root, result, *, remove=False):
    if not getattr(sys, 'frozen', False):
        return result
    try:
        if Path(root) != _shell_folder(0x1c) / 'OpsPlatformAgent' / 'app':
            return result
        desktop = _shell_folder(0x10)  # DesktopDirectory honors redirected desktops.
        system = ctypes.create_unicode_buffer(260)
        if not 0 < ctypes.WinDLL('kernel32').GetSystemDirectoryW(system, len(system)) < len(system):
            raise OSError('无法读取系统目录')
        powershell = Path(system.value) / 'WindowsPowerShell/v1.0/powershell.exe'
        proc = subprocess.run(
            [str(powershell), '-NoProfile', '-NonInteractive', '-Command', _SHORTCUT_SCRIPT],
            env=dict(os.environ, OPS_LINK_PATH=str(desktop / SHORTCUT_NAME), OPS_LINK_TARGET=str(Path(root) / APP),
                     OPS_LINK_ACTION='remove' if remove else 'create'),
            creationflags=subprocess.CREATE_NO_WINDOW, timeout=15, capture_output=True)
        if proc.returncode == 0:
            return result
        if proc.returncode == 2:
            return result + '。已保留桌面同名文件。' + ('' if remove else '如需创建快捷方式，请先将同名文件改名，再运行安装包。')
    except (OSError, subprocess.TimeoutExpired):
        pass
    return result + ('。桌面快捷方式清理结果待确认。' if remove else '。请检查桌面快捷方式，若未创建，可从安装程序启动客户端。')


@contextmanager
def _exclusive_product_change(root):
    # A second installer can stage its payload before it publishes a journal.
    # Keep one handle through staging, registration, recovery and cleanup.
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p]
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    identity = hashlib.sha256(os.path.normcase(os.path.abspath(root)).encode('utf-8')).hexdigest()
    ctypes.set_last_error(0)
    handle = kernel.CreateMutexW(None, False, 'Global\\OpsPlatformAgent-' + identity)
    if not handle:
        raise RuntimeError('无法确认安装状态，请稍后重试。')
    try:
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            raise RuntimeError('其他安装程序正在处理，请等它完成后重试。')
        yield
    finally:
        kernel.CloseHandle(handle)


def uninstall(root,registry=None):
    from client_layout import read_record,uninstall as remove
    root=Path(root)
    with _exclusive_product_change(root):
        record=read_record(root/(UNINSTALL if (root/UNINSTALL).exists() else MARKER))
        result = remove(root,registry) if isinstance(record,dict) and 'files' in record else _uninstall_single(root,registry)
    return _desktop_result(root, result, remove=True) if registry is not None else result


def install_product(source,root,*,upgrading=False,installer_source=None):
    from client_layout import PreparedLayout
    try:
        with _exclusive_product_change(root):
            if (Path(root) / UNINSTALL).exists():
                raise RuntimeError('上次卸载尚未完成')
            recover_upgrade(root)
            from client_layout import PAYLOAD, check_order, read_record
            directory = checked(root)
            old = read_record(directory / MARKER) if (directory / MARKER).exists() else None
            manifest = Path(source).parent / PAYLOAD
            check_order(directory, old, read_record(manifest) if manifest.is_file() else {})
            result = _install_product(source,root,upgrading=upgrading,installer_source=installer_source)
        return _desktop_result(root, result)
    finally:
        if isinstance(source,PreparedLayout):source.release_af()


def _remove_old_program(path):
    from client_layout import read_record, record_id, verify_layout, remove_layout
    reject_links(path)
    if re.fullmatch(r'layout[.](previous|stage)[.][0-9a-f]{16}', path.name):
        record = read_record(path / MARKER)
        if record_id(record) != path.name.split('.')[-1]:
            raise ValueError('旧程序目录与记录不一致')
        # Cleanup may previously have stopped after unlinking the executable.
        # Require ownership and verify every remaining byte before resuming.
        verify_layout(path, record, strict=True, partial=True)
        remove_layout(path, record, partial=True)
        (path / MARKER).unlink()
        path.rmdir()
    else:
        match = re.fullmatch(r'(?:agent[.]previous[.]|uninstaller-)([0-9a-f]{64})[.]exe', path.name)
        if not match or not path.is_file() or digest(path) != match[1]:
            raise ValueError('旧程序摘要不一致')
        path.unlink()


def _remove_old_payload(slot):
    from review_payload import MANIFEST, payload_slot, verify_payload
    reject_links(slot)
    manifest = slot / MANIFEST
    reject_links(manifest)
    checksum = digest(manifest)
    if payload_slot(checksum) != slot.name:
        raise ValueError('旧运行包目录与记录不一致')
    entries = verify_payload(slot, checksum)['files']
    directories = set()
    # Try the running executable first. Never recurse into unlisted directories.
    for entry in sorted(entries, key=lambda item: item['path'] != 'runtime/python.exe'):
        path = slot / entry['path']
        reject_links(path)
        path.unlink()
        directories.update((slot / parent) for parent in Path(entry['path']).parents if parent != Path('.'))
    for directory in sorted(directories, key=lambda path: -len(path.parts)):
        directory.rmdir()
    manifest.unlink()
    slot.rmdir()


def _cleanup_after_upgrade(root, review, installer_source):
    from review_payload import DIRECTORY, payload_slot
    from client_layout import read_record, registry_value
    # The product transaction has committed. Never turn a cleanup warning into
    # a failed upgrade or touch another installation's pending rollback.
    errors = (OSError, ValueError, RuntimeError, TypeError, KeyError, AttributeError)
    complete = True
    try:
        checked(root)
        if (root / UPGRADE).exists() or (root / UNINSTALL).exists() or (
                read_record(root / MARKER)['sha256'] != review['agent_sha256']):
            return False
        current = payload_slot(review['payload_sha256'])
        candidates = [(path, _remove_old_program) for path in root.iterdir()
                      if re.fullmatch(r'layout[.](previous|stage)[.][0-9a-f]{16}|agent[.]previous[.][0-9a-f]{64}[.]exe', path.name)]
        payloads = root / DIRECTORY
        reject_links(payloads)
        candidates.extend((path, _remove_old_payload) for path in payloads.iterdir()
                          if re.fullmatch('[0-9a-f]{16}', path.name) and path.name != current)
        if installer_source is not None and root.name == 'app' and root.parent.name == 'OpsPlatformAgent':
            setup_hash = digest(Path(installer_source))
            cache = root.parent / ('uninstaller-' + setup_hash + '.exe')
            command = subprocess.list2cmdline([str(cache), 'uninstall'])
            if registry_value(WindowsUninstallRegistry.key, 'UninstallString') != (command, winreg.REG_SZ):
                return False
            reject_links(cache)
            if not cache.is_file() or digest(cache) != setup_hash:
                return False
            candidates.extend((path, _remove_old_program) for path in root.parent.iterdir()
                              if re.fullmatch('uninstaller-[0-9a-f]{64}[.]exe', path.name) and path != cache)
        for path, remove in candidates:
            try:
                remove(path)
            except errors:
                complete = False
    except errors:
        return False
    return complete


def _install_product(source,root,*,upgrading=False,installer_source=None):
    from client_layout import PAYLOAD,PreparedLayout,install_with_integration
    prepared=source if isinstance(source,PreparedLayout) else None
    source=Path(source)
    if getattr(sys,'frozen',False) and installer_source is None:
        raise RuntimeError('请使用完整离线安装包')
    if (source.parent/PAYLOAD).is_file():
        if prepared is not None and prepared.checksum(source.parent/'review-release.json')!=digest(source.parent/'review-release.json'):
            raise RuntimeError('本次解包配套记录已更改')
        review=_review_release_record(source)
        if review is None:raise RuntimeError('AF/HCO配套运行环境缺失')
        if prepared is None:
            stage_review_release(source,root,review)
        else:
            from review_payload import DIRECTORY,payload_slot
            slot=payload_slot(review['payload_sha256'])
            prepared.stage_review(source.parent/DIRECTORY/slot,Path(root)/DIRECTORY/slot,review['payload_sha256'])
        result = install_with_integration(prepared if prepared is not None else source.parent,Path(root),upgrading=upgrading,installer_source=installer_source)
        # Reinstall after an interrupted cleanup can have no active marker.
        if not _cleanup_after_upgrade(Path(root), review, installer_source):
            return result + '。部分旧程序未能清理，已保留未确认的文件。请关闭客户端后重新运行安装包。'
        return result
    result=upgrade(source,root) if upgrading else install(source,root)
    if getattr(sys,'frozen',False):
        if installer_source is None:raise RuntimeError('请使用完整离线安装包')
        register_system_entry(root,installer_source,WindowsUninstallRegistry(root))
    return result


def main(bundle_root=None, prepare_source=None, installer_source=None,*,payload_source=None):
    if payload_source is not None:
        print('当前运行程序不含完整离线安装载荷，请使用完整安装包',file=sys.stderr)
        return 1
    parser = argparse.ArgumentParser(description="员工机客户端安装程序")
    parser.add_argument("action", nargs="?", choices=("install", "upgrade", "uninstall"))
    args = parser.parse_args()
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        parser.error("无法找到当前用户的本地应用目录")
    root = Path(local) / "OpsPlatformAgent" / "app"
    bundle = Path(bundle_root) if bundle_root is not None else Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    if args.action is None:
        return graphical_install(bundle / APP, root, prepare_source=prepare_source, installer_source=installer_source)
    try:
        if args.action == "uninstall":
            result = uninstall(root, WindowsUninstallRegistry(root))
        else:
            if getattr(sys, "frozen", False):
                WindowsUninstallRegistry(root).assert_owned()
            source = prepare_source() if prepare_source is not None else bundle / APP
            result = install_product(source,root,upgrading=args.action=='upgrade',installer_source=installer_source)
        print(result)
    except PreparationError as exc:
        return exc.code
    except (OSError, ValueError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


def setup_guidance(root):
    """Only choose copy here. The installer rechecks the layout under its lock."""
    try:
        if (root / UNINSTALL).exists():
            return '上次卸载中断。请先选择「卸载」完成清理，再安装新版。'
        if (root / UPGRADE).exists():
            return '上次升级中断。选择「安装或升级」检查并恢复，再继续安装。'
        if not (root / MARKER).exists():
            if (root / APP).exists() or (root / '_internal').exists():
                return '安装记录缺失，无法确认现有程序。请保留文件，联系管理员核对。'
            if any(root.glob('layout.previous.*')):
                return '没有找到主程序，旧版备份目录仍在。选择「安装或升级」重新安装，无需先卸载。'
    except OSError:
        return '无法读取安装目录。请联系管理员检查当前用户的访问权限。'
    return '卸载时保留个人数据和浏览器登录信息。'


def setup_failure(action, exc):
    # Never echo arbitrary exception text, paths or account details in the UI.
    if isinstance(exc, PreparationError):
        return str(exc)
    prefix = '卸载未完成。' if action == 'uninstall' else '安装未完成。'
    code = getattr(exc, 'winerror', None)
    if code in (32, 33):
        return prefix + '文件正被占用。请等任务结束，退出客户端后重试。'
    if code == 112 or isinstance(exc, OSError) and exc.errno == 28:
        return prefix + '磁盘空间不足。请释放系统盘空间后重试。'
    if isinstance(exc, PermissionError) or code == 5:
        return prefix + '当前用户无法访问安装文件。请联系管理员检查文件权限。'
    message = exc.args[0] if exc.args and isinstance(exc.args[0], str) else ''
    if message in ("禁止覆盖较新版本", "无法确认安装包顺序"):
        return prefix + "安装包较旧或版本无法确认。请保留现有程序，从工作站获取新版。"
    if message == '上次卸载尚未完成':
        return prefix + '上次卸载中断。请先选择「卸载」完成清理，再安装新版。'
    if message == '其他安装程序正在处理，请等它完成后重试。':
        return prefix + message
    if message in ('安装位置已有未知文件，已保留原文件', '安装运行文件已更改，已保留文件',
                   '安装运行文件不完整或包含未知文件，已保留文件', '已有未登记暂存目录，已保留'):
        return prefix + '本机文件与安装记录不符。请勿删除文件，联系管理员核对。'
    if message in ('安装文件复制校验失败', '本次解包文件已更改，已停止安装', '本次解包清单已更改',
                   'REVIEW_PAYLOAD_UNTRUSTED', 'REVIEW_PAYLOAD_CONTENT_CHANGED'):
        return prefix + '安装文件校验失败。请从工作站重新下载完整安装包。'
    return prefix + '暂时无法确认本机状态。请保留文件，联系管理员核对。'


def graphical_install(source, root, prepare_source=None, installer_source=None):
    root = Path(root)
    import tkinter as tk
    from tkinter import messagebox
    if not getattr(sys, "frozen", False):
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from native_buttons import NativeButtons
    from desktop_theme import window_body, heading, StatusSurface, version_label
    from version import VERSION

    window = tk.Tk()
    window.title("员工机客户端安装程序")
    frame = window_body(window, "员工机客户端", "安装与更新")
    heading(frame, "安装员工机客户端", "安装到当前 Windows 用户，无需接管你的日常浏览器。")
    text = tk.StringVar(value=setup_guidance(root))
    surface = StatusSurface(frame, text, title="安装状态")
    busy = False

    def close():
        if busy:
            text.set("正在处理，请等待操作完成后关闭。")
        else:
            window.destroy()

    window.protocol("WM_DELETE_WINDOW", close)

    def execute(action):
        if action == "uninstall":
            return uninstall(root, WindowsUninstallRegistry(root) if getattr(sys, "frozen", False) else None)
        if getattr(sys, "frozen", False):
            WindowsUninstallRegistry(root).assert_owned()
        actual_source = prepare_source() if prepare_source is not None else source
        # Recovery can restore an old marker after the installer has opened.
        result = install_product(actual_source,root,upgrading=(root/MARKER).exists() or (root/UPGRADE).exists(),installer_source=installer_source)
        return result

    def perform(action):
        nonlocal busy
        if busy:
            return
        question = "现在安装或升级 SIT 测试版客户端吗？" if action == "install" else "现在卸载客户端吗？个人数据和浏览器登录信息会保留。"
        if not messagebox.askyesno("请确认", question, parent=window):
            return
        buttons.set_enabled(False)
        busy = True
        text.set("正在安装或升级客户端…" if action == "install" else "正在卸载客户端…")
        window.update_idletasks()
        def finished(result):
            nonlocal busy
            text.set(result)
            busy = False
            buttons.set_enabled(True)

        def work():
            try:
                return execute(action)
            except Exception as exc:
                return setup_failure(action, exc)

        if prepare_source is None:
            finished(work())
        else:
            # Tk stays on its creating thread; the release and installation work
            # runs once in the background. Closing cannot interrupt file changes.
            import queue
            import threading
            results = queue.SimpleQueue()

            def run():
                results.put(work())

            def poll():
                try:
                    result = results.get_nowait()
                except queue.Empty:
                    window.after(80, poll)
                else:
                    finished(result)

            threading.Thread(target=run, name="offline-installer").start()
            window.after(80, poll)

    def launch():
        try:
            launch_installed(root)
            text.set("已启动客户端，请在客户端连接上海 SIT。")
        except (OSError, ValueError, RuntimeError):
            text.set("无法启动，请先完成安装并核实客户端文件。")

    buttons = NativeButtons(frame, [("安装或升级", lambda: perform("install")), ("启动客户端", launch), ("卸载", lambda: perform("uninstall"))], daylight=True, horizontal=True)
    version_label(frame, VERSION)
    window.mainloop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
