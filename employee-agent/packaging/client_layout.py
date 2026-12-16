"""Reviewed P4 parent file-set transactions composed with the existing 0.3 AF payload installer."""
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tempfile
import winreg
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from installer import (APP, MARKER, UPGRADE, UNINSTALL, checked, reject_links, digest, publish_new,
    WindowsUninstallRegistry, register_system_entry, _recover_single, _uninstall_single)
PAYLOAD='installation-files.json'
_NODE_PATH='_internal/playwright/driver/node.exe'
_NODE_BYTES=99_791_176
# Same immutable 1.65.3 pin as BrowserControl; the direct test binds both.
# Keep the installer shell free of Playwright's runtime import closure.
_NODE_SHA256='14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623'
_PROTOCOL=r'Software\Classes\ops-p4-review'
_HOST=r'Software\Google\Chrome\NativeMessagingHosts\com.ops.p4.agent'
_UNINSTALL_KEY=WindowsUninstallRegistry.key
_REGISTRY_FIELDS=[(_UNINSTALL_KEY,name) for name in ('PublisherMarker','DisplayName','UninstallString','NoModify','NoRepair')]+[
    (_PROTOCOL,''),(_PROTOCOL,'URL Protocol'),(_PROTOCOL,'PublisherMarker'),(_PROTOCOL,'Executable'),
    (_PROTOCOL+r'\shell\open\command',''),(_HOST,'')]


def installed_hash(root):
    from installer import installed_hash as verify
    return verify(root)


def registration_hash(root):
    """Validate the current journal and complete target once before registration."""
    try:
        root=checked(root)
        if (root/UNINSTALL).exists():raise RuntimeError('待核实卸载')
        if not (root/UPGRADE).exists():return installed_hash(root)
        intent=read_record(root/UPGRADE)
        if not isinstance(intent,dict) or intent.get('fileset') is not True:
            raise RuntimeError('待核实升级')
        record=read_record(root/MARKER)
        if record!=intent['new']:raise RuntimeError('安装记录不一致')
        validate_layout(record)
        verify_layout(root,record)
        return record['sha256']
    except (OSError,ValueError,RuntimeError,KeyError,TypeError):
        raise RuntimeError('客户端安装尚未确认，未登记协议入口') from None


def _same_owned_path(actual, expected):
    if actual == str(expected):
        return True
    if not isinstance(actual, str) or not re.fullmatch(re.escape(str(expected)), actual, re.ASCII | re.I):
        return False
    try:
        return os.path.samefile(actual, expected)
    except OSError:
        return False


def remove_owned_collectors(root):
    # AF/HCO's protocol tree remains owned and checked by its original registry.
    try:
        value=registry_value(_HOST,'')
        data=Path(os.environ['LOCALAPPDATA'])/'OpsPlatformAgent/data/p4-native-host.json'
        if value is not None and value[1]==winreg.REG_SZ and _same_owned_path(value[0],data):
            reject_links(data)
            if _same_owned_path(json.loads(data.read_text(encoding='utf-8')).get('path'), Path(root)/APP):
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER,_HOST)
    except FileNotFoundError:pass

def prepare_installed_collectors(root):
    """Use the same verified executable; no extra client or machine-wide installer."""
    from installer import PreparationError
    root = checked(root)
    target = root / APP
    if not target.is_file() or target.stat().st_nlink != 1 or digest(target) != installed_hash(root):
        raise RuntimeError('客户端安装记录不匹配，采集组件未启用')
    try:
        # New frozen executable, independent of the temporary installer runtime.
        # Two ACL checks (6 s each), browser (8 s), two load+ready checks (10 s each).
        result = subprocess.run([str(target), '--p4-prepare'], cwd=str(root), close_fds=True,
                                env=dict(os.environ, PYINSTALLER_RESET_ENVIRONMENT='1'),
                                creationflags=subprocess.CREATE_NO_WINDOW, timeout=50)
    except subprocess.TimeoutExpired:
        raise PreparationError(48) from None
    except OSError:
        raise PreparationError(41) from None
    if result.returncode:
        raise PreparationError(result.returncode)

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

def release_order(record):
    if "release" not in record:
        return None
    data = record["release"]
    if (type(data) is not dict or set(data) != {"version", "built_ns"}
            or type(data["built_ns"]) is not int or not 0 < data["built_ns"] < 2**63
            or not isinstance(data["version"], str)
            or not re.fullmatch(r"[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}", data["version"])):
        raise RuntimeError("无法确认安装包顺序")
    return (*map(int, data["version"].split(".")), data["built_ns"])


def validate_layout(record):
    if (not isinstance(record, dict) or set(record) - {"release"} != {'name','sha256','files','optional_files'} or record['name'] != APP
            or not isinstance(record['files'], dict) or not 2 <= len(record['files']) <= 5000):
        raise RuntimeError('安装文件清单无效，已保留文件')
    release_order(record)
    optional=record['optional_files']
    if not isinstance(optional,dict) or set(optional)-{_NODE_PATH} or set(optional)&set(record['files']):
        raise RuntimeError('安装派生文件声明无效')
    if optional:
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

def _process_files(items, action, *, parallel):
    if not parallel or len(items) < 2:
        for item in items:
            action(item)
        return
    # All workers must finish before the caller can publish or recover a layout.
    with ThreadPoolExecutor(max_workers=4) as pool:
        for _ in pool.map(action, items):
            pass


def verify_layout(root, record, *, partial=False, strict=False):
    return _verify_layout(root,record,partial=partial,strict=strict)


def _verify_layout(root, record, *, partial=False, strict=False, checksum=digest):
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
    def verify_file(entry):
        name,path=entry
        item=files[name]
        if (not path.is_file() or item['size'] is not None and path.stat().st_size != item['size']
                or checksum(path) != item['sha256']):
            raise RuntimeError('安装运行文件已更改，已保留文件')
    _process_files(actual.items(),verify_file,parallel=True)
    return record

def record_id(record):
    # Only a directory label; full manifests must still match byte-for-byte.
    return hashlib.sha256(json.dumps(record,sort_keys=True,separators=(',',':')).encode()).hexdigest()[:16]

def source_record(source):
    source=checked(source)
    record=validate_layout(read_record(source/PAYLOAD))
    verify_layout(source,record)
    return record


class PreparedLayout:
    """Own only this invocation's native reconstruction, never an old source."""
    def __init__(self, parent):
        parent=checked(parent)
        parent.mkdir(parents=True,exist_ok=True)
        self.directory=tempfile.TemporaryDirectory(prefix='ops-compact-',dir=parent)
        self.root=Path(self.directory.name)
        self._restored=None
        self._af_handles={}

    @staticmethod
    def _file_id(path):
        value=path.lstat()
        return (value.st_dev,value.st_ino,value.st_size,value.st_nlink,getattr(value,'st_file_attributes',0))

    @contextmanager
    def _write_restored(self,path):
        name=Path(path).relative_to(self.root).as_posix()
        if not name.startswith('review-payloads/'):
            with path.open('xb') as out:yield out
            return
        import ctypes,msvcrt
        from ctypes import wintypes
        kernel=ctypes.WinDLL('kernel32',use_last_error=True)
        kernel.CreateFileW.argtypes=[wintypes.LPCWSTR,wintypes.DWORD,wintypes.DWORD,ctypes.c_void_p,wintypes.DWORD,wintypes.DWORD,wintypes.HANDLE]
        kernel.CreateFileW.restype=wintypes.HANDLE
        kernel.GetCurrentProcess.restype=wintypes.HANDLE
        kernel.DuplicateHandle.argtypes=[wintypes.HANDLE,wintypes.HANDLE,wintypes.HANDLE,ctypes.POINTER(wintypes.HANDLE),wintypes.DWORD,wintypes.BOOL,wintypes.DWORD]
        kernel.DuplicateHandle.restype=wintypes.BOOL
        kernel.CloseHandle.argtypes=[wintypes.HANDLE]
        handle=kernel.CreateFileW(str(path),0xC0000000,0x1|0x4,None,1,0x80,None)
        if handle==wintypes.HANDLE(-1).value:raise ctypes.WinError(ctypes.get_last_error())
        try:fd=msvcrt.open_osfhandle(handle,os.O_BINARY|os.O_RDWR)
        except BaseException:
            kernel.CloseHandle(handle);raise
        with os.fdopen(fd,'w+b') as stream:
            yield stream
            stream.flush()
            duplicate=wintypes.HANDLE();process=kernel.GetCurrentProcess()
            if not kernel.DuplicateHandle(process,handle,process,ctypes.byref(duplicate),0x80000000,False,0):
                raise ctypes.WinError(ctypes.get_last_error())
            try:self._af_handles[name]=(duplicate.value,self._file_id(path))
            except BaseException:
                kernel.CloseHandle(duplicate);raise

    def release_af(self):
        if self._af_handles:
            import ctypes
            kernel=ctypes.WinDLL('kernel32',use_last_error=True)
            kernel.CloseHandle.argtypes=[ctypes.c_void_p]
            for name,(handle,_) in list(self._af_handles.items()):
                # Consume each proof before releasing its write protection.
                if self._restored is not None:self._restored.pop(name,None)
                del self._af_handles[name]
                kernel.CloseHandle(handle)

    @staticmethod
    def _identity(path):
        value=path.lstat()
        return (value.st_dev,value.st_ino,value.st_size,value.st_mtime_ns,value.st_ctime_ns,
                value.st_nlink,getattr(value,'st_file_attributes',0))

    def restore(self, source, expected):
        from slim_transport import restore_directory,restore_tar
        try:
            layout=(restore_tar if Path(source).is_file() else restore_directory)(source,expected,self.root,_writer=self._write_restored)
        except BaseException:
            self.release_af();raise
        # Only this successful native reconstruction can supply these facts.
        # No old directory, marker or caller-provided manifest is trusted.
        try:
            files={row['path']:(row['sha256'],row['bytes']) for row in layout['release_files']}
            files[APP]=(layout['original_exe_sha256'],layout['original_exe_bytes'])
            self._restored={name:(checksum,size,self._af_handles[name][1] if name.startswith('review-payloads/') else self._identity(self.root/name)) for name,(checksum,size) in files.items()}
        except BaseException:
            self.release_af();raise

    def checksum(self, path):
        if self._restored is None:return digest(path)
        name=Path(path).relative_to(self.root).as_posix()
        # AF proof is usable only while the same object is OS write-protected.
        if name.startswith('review-payloads/'):
            held=self._af_handles.get(name)
            if held is None:return digest(path)
            if self._file_id(Path(path))!=held[1]:raise ValueError('REVIEW_PAYLOAD_UNTRUSTED')
            return self._restored[name][0]
        item=self._restored.get(name)
        if item is None or self._identity(Path(path))!=item[2]:
            raise RuntimeError('本次解包文件已更改，已停止安装')
        return item[0]

    def record(self, source):
        if self._restored is None:return source_record(source)
        if self.checksum(self.root/PAYLOAD)!=digest(self.root/PAYLOAD):
            raise RuntimeError('本次解包清单已更改')
        record=validate_layout(read_record(self.root/PAYLOAD))
        return _verify_layout(self.root,record,checksum=self.checksum)

    def stage_review(self, source, destination, expected):
        from review_payload import move_prepared_payload
        if self._restored is None or not self._af_handles:
            return move_prepared_payload(source,destination,expected)
        from review_payload import _payload,verify_payload,reject_path
        value,actual=_payload(source,expected)
        for name,(path,_) in actual.items():
            key=path.relative_to(self.root).as_posix()
            if key not in self._af_handles or self._file_id(path)!=self._af_handles[key][1]:
                raise ValueError('REVIEW_PAYLOAD_UNTRUSTED')
        for entry in value['files']:
            if self.checksum(actual[entry['path']][0])!=entry['sha256']:
                raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
        destination=reject_path(destination)
        if destination.exists():
            verify_payload(destination,expected)
            self.release_af()
            return
        destination.parent.mkdir(parents=True,exist_ok=True)
        # No reusable proof survives the final release-and-rename boundary.
        self.release_af()
        os.rename(source,destination)

    def __fspath__(self):
        return str(self.root/APP)

    def close(self):
        self.release_af()
        self.directory.cleanup()

    def stage(self, source, destination, record, **unused):
        # _apply_layout has just fully verified the reconstructed file set.
        # Existing destinations never acquire ownership from their name.
        destination=checked(destination)
        if destination.exists():
            return copy_layout(source,destination,record,bundle=True)
        destination.mkdir()
        publish_new(destination/MARKER,json.dumps(record,sort_keys=True).encode())
        for name in ('_internal',APP):
            reject_links(self.root/name)
            os.rename(self.root/name,destination/name)

    def apply(self, root, **options):
        return _apply_layout(self.root,root,stage_source=self.stage,read_source=self.record,**options)

def copy_layout(source, destination, record, *, bundle=False, strict=True, backup=False):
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
    def copy_file(entry):
        name,item=entry
        target=destination/name
        if target.exists():return
        origin=source/name
        reject_links(origin)
        if not origin.exists() and name in record.get('optional_files',{}):return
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
    _process_files(layout_files(record).items(),copy_file,parallel=backup)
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
    return _apply_layout(source,root,upgrade_existing=upgrade_existing,finalize=finalize,registry=registry)


def check_order(root, old, new):
    incoming = release_order(new)
    previous = [old] if old is not None else []
    if old is None:
        for folder in root.glob("layout.previous.*"):
            reject_links(folder)
            if not (folder/MARKER).is_file():
                continue
            reject_links(folder/MARKER)
            backup_record = read_record(folder/MARKER)
            if folder.name == "layout.previous." + record_id(backup_record):
                previous.append(backup_record)
    for installed in previous:
        active = release_order(installed)
        if active and (not incoming or incoming < active or (incoming == active and installed != new)):
            raise RuntimeError("禁止覆盖较新版本")


def _apply_layout(source, root, *, upgrade_existing=False, finalize=None, registry=None, stage_source=copy_layout, read_source=source_record):
    root=checked(root);recover_upgrade(root)
    new=read_source(source)
    old=read_record(root/MARKER) if (root/MARKER).exists() else None
    check_order(root, old, new)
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
    stage_source(source,stage,new,bundle=True)
    if old is not None:
        backup=root/('layout.previous.'+record_id(old))
        copy_layout(root,backup,old,backup=True)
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
    # The journal is already committed. Let product cleanup retry a locked
    # staging directory without reporting the installation itself as failed.
    try:
        (stage/MARKER).unlink();stage.rmdir()
    except OSError:
        pass
    return '升级完成' if old is not None and old!=new else '已安装' if old is not None else '安装完成'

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
        (_PROTOCOL,''):'URL:OPS AF/HCO Review',(_PROTOCOL,'URL Protocol'):'',
        (_PROTOCOL,'PublisherMarker'):'OpsPlatformEmployeeAgent-review-v1',(_PROTOCOL,'Executable'):str(root/APP),
        (_PROTOCOL+r'\shell\open\command',''):'"'+str(root/APP)+'" --review-url "%1"',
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
    for tool in ('rapido','columbia','rituals'):
        identity=read_record(Path(source)/f'_internal/p4-components/collectors/{tool}/collector-manifest.json')['extension_id']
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
    protocol_changed=any(row["key"].startswith(_PROTOCOL) and registry_value(row["key"],row["name"]) != (tuple(row["old"]) if row["old"] is not None else None) for row in snapshot)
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
    if protocol_changed:
        from installer import notify_protocol_associations
        notify_protocol_associations()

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

def install_with_integration(source,root,*,upgrading=False,installer_source=None):
    prepared=source if isinstance(source,PreparedLayout) else None
    apply=prepared.apply if prepared is not None else lambda root,**options:apply_layout(Path(source),root,**options)
    source=prepared.root if prepared is not None else source
    if not getattr(sys,'frozen',False):
        return apply(Path(root),upgrade_existing=upgrading)
    if not Path(source).is_dir() or not (Path(source)/PAYLOAD).is_file():
        raise RuntimeError('当前运行程序不含完整安装载荷，请使用完整安装包')
    # apply performs complete byte verification before its first mutation.
    registry=WindowsUninstallRegistry(root);registry.assert_owned()
    # Finish an earlier journal before taking a new registry baseline.
    recover_upgrade(root)
    setup=Path(installer_source) if installer_source is not None else None
    if setup is None or not setup.is_absolute() or not setup.is_file():raise RuntimeError('请使用完整离线安装包')
    reject_links(setup)
    previous=snapshot_registry(Path(root),setup,Path(source))
    def finish():
        register_system_entry(root,setup,registry)
        prepare_installed_collectors(root)
    return apply(Path(root),upgrade_existing=upgrading,finalize=finish,registry=previous)
