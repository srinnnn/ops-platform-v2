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
import base64
from pathlib import PurePosixPath

APP = "agent.exe"
MARKER = "installation.json"
UPGRADE = "upgrade-pending.json"
UNINSTALL = "uninstall-pending.json"
PAYLOAD = "payload/installation-files.json"
_NODE_PATH = '_internal/playwright/driver/node.exe'
_NODE_BYTES = 99_791_176


class WindowsUninstallRegistry:
    """Only the current user's product entry; no machine-wide changes."""
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpsPlatformEmployeeAgent"

    def register(self, uninstaller):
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

    def assert_owned(self):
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
    reject_links(installer)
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
        with installer.open("rb") as src, cache.open("xb") as out:
            shutil.copyfileobj(src, out)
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
    if new == old:
        return "已安装"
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
    reject_links(root / MARKER)
    marker = root / MARKER
    try:
        record = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError("安装记录不存在或损坏，已保留文件") from exc
    if 'files' in record:
        validate_layout(record)
        verify_layout(root, record)
        return record['sha256']
    if set(record) != {"name", "sha256"} or record["name"] != APP or not isinstance(record["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
        raise RuntimeError("安装记录无效，已保留文件")
    return record["sha256"]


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


def prepare_installed_collectors(root):
    """Use the same verified executable; no extra client or machine-wide installer."""
    root = checked(root)
    target = root / APP
    if not target.is_file() or target.stat().st_nlink != 1 or digest(target) != installed_hash(root):
        raise RuntimeError('客户端安装记录不匹配，采集组件未启用')
    try:
        result = subprocess.run([str(target), '--p4-prepare'], cwd=str(root), close_fds=True,
                                creationflags=subprocess.CREATE_NO_WINDOW, timeout=10)
    except subprocess.TimeoutExpired:
        raise RuntimeError('客户端已安装；采集入口配置尚未确认，请先核实原操作') from None
    if result.returncode:
        raise RuntimeError('客户端已安装；采集入口尚未配置，请联系管理员核对原入口')


def remove_owned_collectors(root):
    """Remove only registry pointers that still name this exact installed client."""
    target = str(Path(root) / APP)
    protocol = r'Software\Classes\ops-p4-review'
    command_key = protocol + r'\shell\open\command'
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, command_key) as key:
            owned = winreg.QueryValueEx(key, '')[0] == '"' + target + '" "%1"'
        if owned:
            for key in (command_key, protocol + r'\shell\open', protocol + r'\shell', protocol):
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
    except FileNotFoundError:
        pass
    host = r'Software\Google\Chrome\NativeMessagingHosts\com.ops.p4.agent'
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, host) as key:
            manifest = Path(winreg.QueryValueEx(key, '')[0])
        expected = Path(os.environ.get('LOCALAPPDATA', '')) / 'OpsPlatformAgent/data/p4-native-host.json'
        if manifest == expected and json.loads(manifest.read_text(encoding='utf-8')).get('path') == target:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, host)
    except FileNotFoundError:
        pass


def install(source, root):
    root = checked(root)
    source = Path(source)
    if not source.is_file() or source.is_symlink():
        raise ValueError("客户端安装文件不可用")
    source_hash = digest(source)
    root.mkdir(parents=True, exist_ok=True)
    target, marker = root / APP, root / MARKER
    if target.exists() or marker.exists():
        if target.is_file() and marker.is_file() and installed_hash(root) == digest(target) == source_hash:
            return "已安装"
        raise RuntimeError("安装位置已有不同文件，已保留原文件")
    created = False
    try:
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
    if isinstance(registry, WindowsUninstallRegistry):
        remove_owned_collectors(root)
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


_install_single = install
_upgrade_single = upgrade
_recover_single = recover_upgrade
_uninstall_single = uninstall


def read_record(path):
    reject_links(path)
    if path.stat().st_size > 1024 * 1024:
        raise RuntimeError('安装文件清单过大，已保留文件')
    def unique(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError('duplicate installation field')
            value[key] = item
        return value
    try:
        return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique)
    except (ValueError, UnicodeError) as exc:
        raise RuntimeError('安装文件清单无效，已保留文件') from exc


def validate_layout(record):
    if (not isinstance(record, dict) or set(record) != {'name','sha256','files','optional_files'} or record['name'] != APP
            or not isinstance(record['files'], dict) or not 2 <= len(record['files']) <= 5000):
        raise RuntimeError('安装文件清单无效，已保留文件')
    optional=record['optional_files']
    if not isinstance(optional,dict) or set(optional)-{_NODE_PATH} or set(optional)&set(record['files']):
        raise RuntimeError('安装派生文件声明无效')
    if optional:
        from browser_control import _NODE_SHA256
        if optional[_NODE_PATH]!={'sha256':_NODE_SHA256,'size':_NODE_BYTES}:
            raise RuntimeError('派生浏览器运行文件与原完整性要求不一致')
    seen = set()
    for name, item in {**record['files'],**optional}.items():
        parts = PurePosixPath(name).parts if isinstance(name, str) else ()
        if (not parts or PurePosixPath(name).as_posix() != name or '\\' in name
                or any(part in ('.','..') or any(char in '<>:"|?*' for char in part) or part.endswith(('.', ' '))
                       or any(ord(char) < 32 for char in part)
                       or part.split('.')[0].upper() in {'CON','PRN','AUX','NUL',*[f'COM{i}' for i in range(1,10)],*[f'LPT{i}' for i in range(1,10)]} for part in parts)
                or name != APP and (len(parts) < 2 or parts[0] != '_internal')
                or name.casefold() in seen or not isinstance(item, dict) or set(item) != {'sha256','size'}
                or not isinstance(item['sha256'], str) or not re.fullmatch('[0-9a-f]{64}', item['sha256'])
                or type(item['size']) is not int or item['size'] < 0):
            raise RuntimeError('安装文件路径或摘要无效，已保留文件')
        seen.add(name.casefold())
    if APP not in record['files'] or record['files'][APP]['sha256'] != record['sha256']:
        raise RuntimeError('客户端与文件清单不一致，已保留文件')
    return record


def layout_files(record):
    if 'files' in record:
        validate_layout(record)
        return {**record['files'],**record['optional_files']}
    if set(record) != {'name','sha256'} or record['name'] != APP or not isinstance(record['sha256'],str) or not re.fullmatch('[0-9a-f]{64}',record['sha256']):
        raise RuntimeError('旧客户端安装记录无效，已保留文件')
    return {APP:{'sha256':record['sha256'], 'size':None}}


def ordinary_files(root):
    reject_links(root)
    if not root.is_dir():
        raise RuntimeError('安装运行目录无效，已保留文件')
    found = {}
    for directory, dirs, names in os.walk(root, followlinks=False):
        for name in dirs + names:
            path = Path(directory) / name
            reject_links(path)
            if path.is_file():
                found[path.relative_to(root).as_posix()] = path
            elif not path.is_dir():
                raise RuntimeError('安装目录包含未知对象，已保留文件')
    return found


def verify_layout(root, record, *, partial=False, strict=False):
    root = checked(root)
    files = layout_files(record)
    actual = {}
    reject_links(root / APP)
    if (root / APP).exists():actual[APP] = root / APP
    if (root / '_internal').exists():
        actual.update({'_internal/'+name:path for name,path in ordinary_files(root/'_internal').items()})
    if strict:
        all_files = ordinary_files(root)
        if set(all_files) - set(files) - {MARKER}:
            raise RuntimeError('安装暂存或备份含未知文件，已保留文件')
    allowed_dirs={str(parent) for name in files for parent in PurePosixPath(name).parents if str(parent)!='.'}
    scan=root if strict else root/'_internal'
    if scan.exists():
        for directory,dirs,_ in os.walk(scan,followlinks=False):
            for name in dirs:
                path=Path(directory)/name
                reject_links(path)
                if path.relative_to(root).as_posix() not in allowed_dirs:
                    raise RuntimeError('安装目录包含未知目录，已保留文件')
    if (root/'_internal').exists() and '_internal' not in allowed_dirs:
        raise RuntimeError('已有未知运行目录，已保留文件')
    required=set(record['files']) if 'files' in record else set(files)
    if set(actual) - set(files) or not partial and not required <= set(actual):
        raise RuntimeError('安装运行文件不完整或包含未知文件，已保留文件')
    for name,path in actual.items():
        item=files[name]
        if (not path.is_file() or item['size'] is not None and path.stat().st_size != item['size']
                or digest(path) != item['sha256']):
            raise RuntimeError('安装运行文件已更改，已保留文件')
    return record


def record_id(record):
    # Only a directory label; full manifests must still match byte-for-byte.
    return hashlib.sha256(json.dumps(record,sort_keys=True,separators=(',',':')).encode()).hexdigest()[:16]


def source_record(source):
    source=checked(source)
    record=validate_layout(read_record(source/PAYLOAD))
    for name,item in layout_files(record).items():
        path=source/('payload/'+APP if name==APP else name.removeprefix('_internal/'))
        for parent in (path,*path.parents):
            if parent==source.parent:break
            reject_links(parent)
        if not path.exists() and name in record['optional_files']:continue
        if not path.is_file() or path.stat().st_size!=item['size'] or digest(path)!=item['sha256']:
            raise RuntimeError('安装来源文件不完整或已更改')
    return record


def copy_layout(source, destination, record, *, bundle=False, strict=True):
    destination=checked(destination)
    existed=destination.exists()
    destination.mkdir(parents=True,exist_ok=True)
    marker=destination/MARKER
    if marker.exists():
        if read_record(marker)!=record:raise RuntimeError('已有不同安装暂存，已保留')
    else:
        if existed and strict:raise RuntimeError('已有未登记暂存目录，已保留')
        publish_new(marker,json.dumps(record,sort_keys=True).encode())
    verify_layout(destination,record,partial=True,strict=strict)
    for name,item in layout_files(record).items():
        target=destination/name
        if target.exists():continue
        origin=source/('payload/'+APP if name==APP else name.removeprefix('_internal/')) if bundle else source/name
        reject_links(origin)
        if not origin.exists() and name in record.get('optional_files',{}):continue
        target.parent.mkdir(parents=True,exist_ok=True)
        # An interrupted partial copy is never mistaken for an owned file.
        temporary=None
        try:
            with origin.open('rb') as inp, tempfile.NamedTemporaryFile(dir=target.parent,delete=False) as temp:
                temporary=Path(temp.name)
                shutil.copyfileobj(inp,temp);temp.flush();os.fsync(temp.fileno())
            if digest(temporary)!=item['sha256']:raise RuntimeError('安装文件复制校验失败')
            os.rename(temporary,target)
        finally:
            if temporary is not None:temporary.unlink(missing_ok=True)
    verify_layout(destination,record,strict=strict)


def remove_layout(root, record, *, partial=False):
    verify_layout(root,record,partial=partial)
    # Refuse a locked running executable before changing any runtime file.
    for name in sorted(layout_files(record),key=lambda name:(name!=APP,name)):
        path=root/name
        if path.exists():path.unlink()
    internal=root/'_internal'
    if internal.exists():
        for directory,_,_ in os.walk(internal,topdown=False):Path(directory).rmdir()


def recover_layout(root, record):
    if set(record) != {'fileset','old','new','registry'} or record['fileset'] is not True:
        raise RuntimeError('文件集升级记录无效，已保留文件')
    old,new=record['old'],validate_layout(record['new'])
    if old is not None:layout_files(old)
    if old==new:
        verify_layout(root,old)
        if read_record(root/MARKER)!=old:raise RuntimeError('安装记录已被改动，已保留')
        if record['registry'] is not None:restore_integration(record['registry'])
        (root/UPGRADE).unlink()
        return
    stage=root/('layout.stage.'+record_id(new))
    backup=root/('layout.previous.'+record_id(old)) if old is not None else None
    if backup is not None:
        if read_record(backup/MARKER)!=old:raise RuntimeError('安装回退记录不匹配')
        verify_layout(backup,old,strict=True)
    if (root/MARKER).exists() and read_record(root/MARKER) not in (old,new):
        raise RuntimeError('安装记录已被改动，已保留文件')
    if stage.exists():
        if read_record(stage/MARKER)!=new:raise RuntimeError('安装暂存记录不匹配')
        verify_layout(stage,new,partial=True,strict=True)
    candidates={}
    for current in (old,new):
        if current is not None:
            for name,item in layout_files(current).items():candidates.setdefault(name,[]).append(item)
    present={}
    if (root/APP).exists():present[APP]=root/APP
    if (root/'_internal').exists():present.update({'_internal/'+name:path for name,path in ordinary_files(root/'_internal').items()})
    allowed_dirs={str(parent) for name in candidates for parent in PurePosixPath(name).parents if str(parent)!='.'}
    if (root/'_internal').exists():
        for directory,dirs,_ in os.walk(root/'_internal',followlinks=False):
            for name in dirs:
                if (Path(directory)/name).relative_to(root).as_posix() not in allowed_dirs:
                    raise RuntimeError('恢复发现未知目录，已保留全部文件')
    for name,path in present.items():
        reject_links(path)
        if name not in candidates or not path.is_file() or not any(digest(path)==item['sha256'] for item in candidates[name]):
            raise RuntimeError('恢复发现未知或改动文件，已保留全部文件')
    if record['registry'] is not None:restore_integration(record['registry'])
    for name in sorted(present,key=lambda name:(name!=APP,name)):present[name].unlink()
    if (root/'_internal').exists():
        for directory,_,_ in os.walk(root/'_internal',topdown=False):Path(directory).rmdir()
    if (root/MARKER).exists():(root/MARKER).unlink()
    if old is not None:copy_layout(backup,root,old,strict=False)
    (root/UPGRADE).unlink()
    if stage.exists():
        remove_layout(stage,new,partial=True);(stage/MARKER).unlink();stage.rmdir()


def recover_upgrade(root):
    root=checked(root)
    journal=root/UPGRADE
    if not journal.exists():return
    record=read_record(journal)
    if isinstance(record,dict) and record.get('fileset') is True:return recover_layout(root,record)
    return _recover_single(root)


def apply_layout(source, root, *, upgrade_existing=False, finalize=None, registry=None):
    root=checked(root);recover_upgrade(root)
    new=source_record(source)
    old=read_record(root/MARKER) if (root/MARKER).exists() else None
    if old is not None:
        verify_layout(root,old)
        if not upgrade_existing and old!=new:raise RuntimeError('安装位置已有不同文件，已保留原文件')
    elif (root/APP).exists() or (root/'_internal').exists():raise RuntimeError('安装位置已有未知文件，已保留原文件')
    root.mkdir(parents=True,exist_ok=True)
    if old==new:
        intent={'fileset':True,'old':old,'new':new,'registry':registry}
        publish_new(root/UPGRADE,json.dumps(intent,sort_keys=True).encode())
        try:
            if finalize is not None:finalize()
            verify_layout(root,new)
            (root/UPGRADE).unlink()
        except BaseException:
            recover_upgrade(root)
            raise
        return '已安装'
    stage=root/('layout.stage.'+record_id(new))
    copy_layout(source,stage,new,bundle=True)
    if old is not None:
        backup=root/('layout.previous.'+record_id(old))
        copy_layout(root,backup,old)
    intent={'fileset':True,'old':old,'new':new,'registry':registry}
    publish_new(root/UPGRADE,json.dumps(intent,sort_keys=True).encode())
    try:
        if old is not None:remove_layout(root,old)
        os.rename(stage/'_internal',root/'_internal')
        os.rename(stage/APP,root/APP)
        if (root/MARKER).exists():(root/MARKER).unlink()
        publish_new(root/MARKER,json.dumps(new,sort_keys=True).encode())
        verify_layout(root,new)
        if finalize is not None:finalize()
        verify_layout(root,new)
        (root/UPGRADE).unlink()
    except BaseException:
        recover_upgrade(root)
        raise
    (stage/MARKER).unlink();stage.rmdir()
    return '升级完成' if old is not None and old!=new else '已安装' if old is not None else '安装完成'


def install(source, root, **kwargs):
    if Path(source).is_dir():return apply_layout(Path(source),Path(root),**kwargs)
    return _install_single(source,root)


def upgrade(source, root, **kwargs):
    if Path(source).is_dir():return apply_layout(Path(source),Path(root),upgrade_existing=True,**kwargs)
    recover_upgrade(root)
    if 'files' in read_record(Path(root)/MARKER):raise RuntimeError('目录版客户端需要完整安装载荷，已保留原文件')
    return _upgrade_single(source,root)


def uninstall(root, registry=None):
    root=checked(root);recover_upgrade(root)
    pending=root/UNINSTALL
    record=read_record(pending) if pending.exists() else read_record(root/MARKER)
    if 'files' not in record:return _uninstall_single(root,registry)
    validate_layout(record)
    if (root/MARKER).exists() and read_record(root/MARKER)!=record:
        raise RuntimeError('安装记录已改动，已保留全部文件')
    verify_layout(root,record,partial=pending.exists())
    if registry is not None:registry.assert_owned()
    if not pending.exists():publish_new(pending,json.dumps(record,sort_keys=True).encode())
    if isinstance(registry,WindowsUninstallRegistry):remove_owned_collectors(root)
    remove_layout(root,record,partial=True)
    if (root/MARKER).exists():
        if read_record(root/MARKER)!=record:raise RuntimeError('安装记录已改动，已保留')
        (root/MARKER).unlink()
    if registry is not None:registry.unregister()
    pending.unlink()
    return '卸载完成，个人数据已保留'


_PROTOCOL=r'Software\Classes\ops-p4-review'
_HOST=r'Software\Google\Chrome\NativeMessagingHosts\com.ops.p4.agent'
_UNINSTALL_KEY=WindowsUninstallRegistry.key
_REGISTRY_FIELDS=[(_UNINSTALL_KEY,name) for name in ('PublisherMarker','DisplayName','UninstallString','NoModify','NoRepair')]+[
    (_PROTOCOL,''),(_PROTOCOL,'URL Protocol'),(_PROTOCOL+r'\shell\open\command',''),(_HOST,'')]


def registry_value(key,name):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,key) as handle:
            return winreg.QueryValueEx(handle,name)
    except FileNotFoundError:return None


def snapshot_registry(root,setup,source):
    cache=checked(root).parent/('uninstaller-'+digest(setup)+'.exe')
    expected={(_UNINSTALL_KEY,'PublisherMarker'):'OpsPlatformEmployeeAgent-v1',
        (_UNINSTALL_KEY,'DisplayName'):'OPS 员工机客户端',
        (_UNINSTALL_KEY,'UninstallString'):subprocess.list2cmdline([str(cache),'uninstall']),
        (_UNINSTALL_KEY,'NoModify'):1,(_UNINSTALL_KEY,'NoRepair'):1,
        (_PROTOCOL,''):'URL:员工机复核任务',(_PROTOCOL,'URL Protocol'):'',
        (_PROTOCOL+r'\shell\open\command',''):'"'+str(root/APP)+'" "%1"',
        (_HOST,''):str(Path(os.environ['LOCALAPPDATA'])/'OpsPlatformAgent/data/p4-native-host.json')}
    result=[]
    for key,name in _REGISTRY_FIELDS:
        old=registry_value(key,name)
        if old is not None and (old[1] not in (winreg.REG_SZ,winreg.REG_EXPAND_SZ,winreg.REG_DWORD)
                                or type(old[0]) not in (str,int)):
            raise RuntimeError('已有注册值格式不受支持，已保留')
        result.append({'key':key,'name':name,'old':list(old) if old is not None else None,
                       'new':[expected[key,name],winreg.REG_DWORD if type(expected[key,name]) is int else winreg.REG_SZ]})
    data=checked(Path(os.environ['LOCALAPPDATA'])/'OpsPlatformAgent/data')
    origins={}
    for tool in ('rapido','columbia'):
        identity=read_record(Path(source)/f'p4-components/collectors/{tool}/collector-manifest.json')['extension_id']
        if not re.fullmatch('[a-p]{32}',identity):raise RuntimeError('采集扩展身份无效')
        origins['chrome-extension://'+identity+'/']=tool
    expected_files={
        'p4-native.json':{'mode':'device_collector','origins':origins,
            'collector_channels':{tool:str(data/'p4-sessions'/(tool+'-collector.json')) for tool in origins.values()}},
        'p4-native-host.json':{'name':'com.ops.p4.agent','description':'员工机客户端受控采集桥',
            'path':str(root/APP),'type':'stdio','allowed_origins':list(origins)}}
    manifests=[]
    for name,desired in expected_files.items():
        path=data/name;reject_links(path)
        if path.exists() and (not path.is_file() or path.stat().st_size>65536):raise RuntimeError('已有采集配置无效，已保留')
        old=base64.b64encode(path.read_bytes()).decode() if path.exists() else None
        new=(json.dumps(desired,ensure_ascii=False,indent=2)+'\n').encode()
        manifests.append({'name':name,'old':old,'new_sha256':hashlib.sha256(new).hexdigest()})
    return {'values':result,'manifests':manifests}


def restore_registry(snapshot):
    if not isinstance(snapshot,list) or not all(isinstance(row,dict) for row in snapshot) or [(row.get('key'),row.get('name')) for row in snapshot]!=_REGISTRY_FIELDS:
        raise RuntimeError('注册回退记录无效，已保留')
    # Preflight the entire set before changing any pointer.
    for row in snapshot:
        if set(row)!={'key','name','old','new'}:raise RuntimeError('注册回退记录无效')
        for label,value in (('old',row['old']),('new',row['new'])):
            if value is None and label=='old':continue
            if (not isinstance(value,list) or len(value)!=2
                    or value[1] not in (winreg.REG_SZ,winreg.REG_EXPAND_SZ,winreg.REG_DWORD)
                    or value[1]==winreg.REG_DWORD and (type(value[0]) is not int or not 0<=value[0]<=0xffffffff)
                    or value[1]!=winreg.REG_DWORD and (not isinstance(value[0],str) or len(value[0])>32768)):
                raise RuntimeError('注册回退值无效，已保留')
        current=registry_value(row['key'],row['name'])
        if current is not None:current=list(current)
        if current not in (row['old'],row['new']):
            raise RuntimeError('注册入口已被其他程序更改，已保留')
    for row in reversed(snapshot):
        current=registry_value(row['key'],row['name'])
        if (list(current) if current is not None else None)==row['old']:continue
        if row['old'] is None:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,row['key'],0,winreg.KEY_SET_VALUE) as handle:
                winreg.DeleteValue(handle,row['name'])
        else:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER,row['key']) as handle:
                winreg.SetValueEx(handle,row['name'],0,row['old'][1],row['old'][0])
    for key in (_HOST,_PROTOCOL+r'\shell\open\command',_PROTOCOL+r'\shell\open',_PROTOCOL+r'\shell',_PROTOCOL,_UNINSTALL_KEY):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,key) as handle:
                children,values,_=winreg.QueryInfoKey(handle)
            if children==values==0:winreg.DeleteKey(winreg.HKEY_CURRENT_USER,key)
        except FileNotFoundError:pass


def restore_integration(snapshot):
    if not isinstance(snapshot,dict) or set(snapshot)!={'values','manifests'}:
        raise RuntimeError('采集入口回退记录无效')
    manifests=snapshot['manifests']
    if not isinstance(manifests,list) or [item.get('name') for item in manifests]!=['p4-native.json','p4-native-host.json']:
        raise RuntimeError('采集配置回退记录无效')
    data=checked(Path(os.environ['LOCALAPPDATA'])/'OpsPlatformAgent/data')
    changes=[]
    for item in manifests:
        if set(item)!={'name','old','new_sha256'} or not re.fullmatch('[0-9a-f]{64}',item['new_sha256']):raise RuntimeError('采集配置回退记录无效')
        old=base64.b64decode(item['old'],validate=True) if item['old'] is not None else None
        path=data/item['name'];reject_links(path)
        current=path.read_bytes() if path.exists() and path.is_file() and path.stat().st_size<=65536 else None
        if path.exists() and current is None:raise RuntimeError('采集配置已被其他程序更改，已保留')
        if current==old:continue
        if current is None or hashlib.sha256(current).hexdigest()!=item['new_sha256']:
            raise RuntimeError('采集配置已被其他程序更改，已保留')
        changes.append((path,old))
    restore_registry(snapshot['values'])
    for path,old in changes:
        if old is None:path.unlink()
        else:
            with tempfile.NamedTemporaryFile(dir=data,delete=False) as stream:
                stream.write(old);stream.flush();os.fsync(stream.fileno());temporary=Path(stream.name)
            try:os.replace(temporary,path)
            finally:temporary.unlink(missing_ok=True)


def install_with_integration(source,root,*,upgrading=False):
    if not getattr(sys,'frozen',False):
        return upgrade(source,root) if upgrading else install(source,root)
    if not Path(source).is_dir() or not (Path(source)/PAYLOAD).is_file():
        raise RuntimeError('当前运行程序不含完整安装载荷，请使用完整安装包')
    source_record(Path(source))
    registry=WindowsUninstallRegistry();registry.assert_owned()
    # Finish an earlier journal before taking a new registry baseline.
    recover_upgrade(root)
    previous=snapshot_registry(Path(root),Path(sys.executable),Path(source))
    def finish():
        register_system_entry(root,sys.executable,registry)
        prepare_installed_collectors(root)
    return apply_layout(Path(source),Path(root),upgrade_existing=upgrading,finalize=finish,registry=previous)


def main(payload_source=None):
    parser = argparse.ArgumentParser(description="员工机客户端安装程序")
    parser.add_argument("action", nargs="?", choices=("install", "upgrade", "uninstall"))
    args = parser.parse_args()
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        parser.error("无法找到当前用户的本地应用目录")
    root = Path(local) / "OpsPlatformAgent" / "app"
    bundle = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    source = bundle if (bundle / PAYLOAD).is_file() else Path(payload_source) if payload_source is not None else bundle / APP
    if getattr(sys,'frozen',False) and not (bundle/PAYLOAD).is_file():
        print('当前运行程序不含完整安装载荷，请使用完整安装包',file=sys.stderr)
        return 1
    if args.action is None:
        return graphical_install(source, root)
    try:
        if args.action == "uninstall":
            result = uninstall(root, WindowsUninstallRegistry())
        else:
            result = install_with_integration(source,root,upgrading=args.action=='upgrade')
        print(result)
    except (OSError, ValueError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


def graphical_install(source, root):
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
    text = tk.StringVar(value="卸载时保留个人数据和浏览器登录信息。")
    surface = StatusSurface(frame, text, title="安装状态")

    def perform(action):
        question = "现在安装或升级 SIT 测试版客户端吗？" if action == "install" else "现在卸载客户端吗？个人数据和浏览器登录信息会保留。"
        if not messagebox.askyesno("请确认", question, parent=window):
            return
        buttons.set_enabled(False)
        text.set("正在安装或升级客户端…" if action == "install" else "正在卸载客户端…")
        window.update_idletasks()
        try:
            if action == "uninstall":
                result = uninstall(root, WindowsUninstallRegistry() if getattr(sys, "frozen", False) else None)
            else:
                result = install_with_integration(source,root,upgrading=(root/MARKER).exists())
            text.set(result)
        except (OSError, ValueError, RuntimeError):
            text.set("操作未完成，请联系管理员检查安装状态。")
        finally:
            buttons.set_enabled(True)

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
