"""Synthetic file sets only; no real install, registry, keys or browser invocation."""
from contextlib import ExitStack
import base64
import hashlib
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import installer as original
import client_layout as subject
subject.install=lambda source,root,**kw: subject.apply_layout(source,root,**kw) if Path(source).is_dir() else original.install(source,root)
subject.upgrade=lambda source,root,**kw: subject.apply_layout(source,root,upgrade_existing=True,**kw)
subject.launch_installed=original.launch_installed
subject.main=original.main


def metadata(data):return {'sha256':hashlib.sha256(data).hexdigest(),'size':len(data)}


def bundle(base,label):
    root=base/('bundle-'+label);root.mkdir()
    content={'agent.exe':('thin-'+label).encode(), '_internal/python312.dll':('runtime-'+label).encode(),
        '_internal/playwright/driver/node.exe.xz':b'synthetic-compressed-node',
        **{'_internal/p4-components/collectors/'+tool+'/collector-manifest.json':json.dumps({'extension_id':char*32}).encode()
           for tool,char in [('rapido','a'),('columbia','b'),('rituals','c')]}}
    record={'name':'agent.exe','sha256':metadata(content['agent.exe'])['sha256'],
            'files':{name:metadata(data) for name,data in content.items()},'optional_files':{}}
    for name,data in content.items():
        path=root/name
        path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(data)
    (root/subject.PAYLOAD).write_text(json.dumps(record),encoding='utf-8')
    return root,record


class LayoutInstallerTests(unittest.TestCase):
    def test_backup_only_reinstall_keeps_user_data_and_does_not_run_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            root = base / 'app'
            old, record = bundle(base, 'previous')
            new, expected = bundle(base, 'current')
            backup = root / ('layout.previous.' + subject.record_id(record))
            subject.copy_layout(old, backup, record, bundle=True)
            data = base / 'data'
            data.mkdir()
            (data / 'profile').write_bytes(b'synthetic')
            self.assertIn('无需先卸载', original.setup_guidance(root))
            self.assertFalse((root / subject.APP).exists())
            subject.apply_layout(new, root)
            subject.verify_layout(root, expected)
            self.assertEqual(subject.read_record(root / subject.MARKER), expected)
            self.assertEqual((data / 'profile').read_bytes(), b'synthetic')
            self.assertNotIn('无需先卸载', original.setup_guidance(root))

    def test_pending_uninstall_blocks_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            journal = root / original.UNINSTALL
            journal.write_bytes(b'pending')
            self.assertIn('卸载中断', original.setup_guidance(root))
            with patch.object(original, '_install_product') as install:
                with self.assertRaisesRegex(RuntimeError, '上次卸载') as failure:
                    original.install_product(root / 'setup', root)
                install.assert_not_called()
                self.assertIn('卸载中断', original.setup_failure('install', failure.exception))
                self.assertEqual(journal.read_bytes(), b'pending')

    def test_setup_errors_are_actionable_and_private(self):
        locked = PermissionError('private')
        locked.winerror = 32
        for error, expected in [(locked, '占用'), (PermissionError('private'), '权限'),
                                (OSError(28, 'private'), '磁盘'), (ValueError('private'), '保留文件'),
                                (ValueError('REVIEW_PAYLOAD_UNTRUSTED'), '重新下载'),
                                (RuntimeError('安装位置已有未知文件，已保留原文件'), '勿删除'),
                                (original.PreparationError(45), '45')]:
            with self.subTest(expected=expected):
                text = original.setup_failure('install', error)
                self.assertIn(expected, text)
                self.assertNotIn('private', text)
        self.assertIn('卸载未完成', original.setup_failure('uninstall', locked))

    def test_prepare_budget_new_runtime_and_redacted_failure(self):
        from subprocess import TimeoutExpired,CompletedProcess
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            (root/subject.APP).write_bytes(b'agent')
            (root/subject.MARKER).write_text(json.dumps({'name':subject.APP,'sha256':subject.digest(root/subject.APP)}))
            for result, code in [(TimeoutExpired('sensitive',50),48),(OSError('sensitive'),41),
                                 (CompletedProcess([],45),45),(CompletedProcess([],255),49),(CompletedProcess([],0),0)]:
                with patch.object(subject.subprocess,'run',side_effect=[result]) as run:
                    if code:
                        with self.assertRaises(original.PreparationError) as caught:
                            subject.prepare_installed_collectors(root)
                        self.assertEqual(caught.exception.code,code)
                        self.assertNotIn('sensitive',str(caught.exception))
                    else:
                        subject.prepare_installed_collectors(root)
                    run.assert_called_once()
                    self.assertEqual(run.call_args.args[0],[str(root/subject.APP),'--p4-prepare'])
                    self.assertEqual(run.call_args.kwargs['env']['PYINSTALLER_RESET_ENVIRONMENT'],'1')
                    self.assertGreater(run.call_args.kwargs['timeout'],2*6+8+2*10)

    def test_cli_returns_redacted_stage_after_rollback(self):
        import sys
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ,LOCALAPPDATA=directory), \
                patch.object(sys,'argv',['setup','install']), patch.object(original,'install_product',side_effect=original.PreparationError(42)):
            self.assertEqual(original.main(),42)

    def test_verification_and_backup_use_at_most_four_workers(self):
        with tempfile.TemporaryDirectory() as td:
            base=Path(td)
            source,record=bundle(base,'old')
            root=base/'app'
            subject.apply_layout(source,root)
            for phase in ('verify','backup'):
                with self.subTest(phase=phase):
                    barrier=threading.Barrier(4,timeout=5)
                    lock=threading.Lock()
                    threads=set()
                    seen=[]
                    def observe(path):
                        with lock:
                            seen.append(path)
                            threads.add(threading.get_ident())
                            first=len(seen)<=4
                        if first:barrier.wait()
                    def checksum(path):
                        observe(path)
                        return original.digest(path)
                    def copy(inp,out):
                        observe(inp.name)
                        return copy_bytes(inp,out)
                    if phase=='verify':
                        subject._verify_layout(root,record,checksum=checksum)
                    else:
                        other,_=bundle(base,'new')
                        copy_bytes=subject.shutil.copyfileobj
                        def backup_only(inp,out):
                            if Path(inp.name).is_relative_to(root/'_internal') or Path(inp.name)==root/subject.APP:
                                return copy(inp,out)
                            return copy_bytes(inp,out)
                        with patch('client_layout.shutil.copyfileobj',backup_only):
                            subject.apply_layout(other,root,upgrade_existing=True)
                        subject.verify_layout(root/('layout.previous.'+subject.record_id(record)),record,strict=True)
                    self.assertEqual(len(threads),4)
                    self.assertEqual(len(set(seen)),len(record['files']))

    def test_failed_backup_joins_workers_before_retry_and_keeps_original(self):
        with tempfile.TemporaryDirectory() as td:
            base=Path(td)
            source,old=bundle(base,'old')
            other,new=bundle(base,'new')
            root=base/'app'
            subject.apply_layout(source,root)
            started=threading.Event()
            released=threading.Event()
            finished=threading.Event()
            copy_bytes=subject.shutil.copyfileobj
            def fail_backup(inp,out):
                if Path(inp.name)==root/subject.APP:
                    self.assertTrue(started.wait(5))
                    released.set()
                    raise PermissionError('synthetic locked file')
                if Path(inp.name)==root/'_internal/python312.dll':
                    started.set()
                    self.assertTrue(released.wait(5))
                    copy_bytes(inp,out)
                    finished.set()
                    return
                copy_bytes(inp,out)
            with patch('client_layout.shutil.copyfileobj',fail_backup):
                with self.assertRaisesRegex(PermissionError,'locked file'):
                    subject.apply_layout(other,root,upgrade_existing=True)
            self.assertTrue(finished.is_set())
            subject.verify_layout(root,old)
            self.assertEqual(subject.read_record(root/subject.MARKER),old)
            self.assertFalse((root/subject.UPGRADE).exists())
            backup=root/('layout.previous.'+subject.record_id(old))
            subject.verify_layout(backup,old,partial=True,strict=True)
            self.assertFalse((backup/subject.APP).exists())
            subject.apply_layout(other,root,upgrade_existing=True)
            subject.verify_layout(root,new)
            subject.verify_layout(backup,old,strict=True)

    def setUp(self):
        self.notification=patch("installer.notify_protocol_associations");self.notification.start();self.addCleanup(self.notification.stop)

    def test_registration_and_prepare_failures_restore_owned_pointers_and_private_manifests(self):
        for phase in ('register','prepare'):
            with self.subTest(phase=phase),tempfile.TemporaryDirectory() as temp:
                base=Path(temp);old_source,old=bundle(base,'old');source,new=bundle(base,'new')
                local=base/'local';root=local/'OpsPlatformAgent/app';data=local/'OpsPlatformAgent/data'
                subject.install(old_source,root);data.mkdir()
                original_files={'p4-native.json':b'old-owned-config','p4-native-host.json':b'old-owned-host','af-hco.json':b'keep-af-hco'}
                for name,value in original_files.items():(data/name).write_bytes(value)
                setup=base/'complete-setup.exe';setup.write_bytes(b'complete-self-contained-setup')
                command=(subject._PROTOCOL+r'\shell\open\command','')
                values={(subject._UNINSTALL_KEY,'PublisherMarker'):('OpsPlatformEmployeeAgent-v1',subject.winreg.REG_SZ),
                        (subject._UNINSTALL_KEY,'UninstallString'):('old-complete-uninstaller',subject.winreg.REG_SZ),
                        command:('"'+str(root/'agent.exe')+'" --review-url "%1"',subject.winreg.REG_SZ)}
                before=dict(values);keys={key for key,_ in values};writes=[]
                class Handle:
                    def __init__(self,key):self.key=key
                    def __enter__(self):return self.key
                    def __exit__(self,*args):pass
                def open_key(hive,key,*args):
                    if key not in keys:raise FileNotFoundError(key)
                    return Handle(key)
                def create_key(hive,key):keys.add(key);return Handle(key)
                def set_value(key,name,reserved,kind,value):writes.append((key,name));values[key,name]=(value,kind)
                def info(key):
                    children={other[len(key)+1:].split('\\')[0] for other in keys if other.startswith(key+'\\')}
                    return len(children),sum(path==key for path,_ in values),0
                def delete_value(key,name):values.pop((key,name))
                def delete_key(hive,key):keys.discard(key)
                captured={}
                def register(*args):
                    self.assertEqual(Path(args[1]),setup,'卸载缓存来源必须是完整setup，不得是thin')
                    snapshot=subject.read_record(root/subject.UPGRADE)['registry'];captured.update(snapshot)
                    for row in snapshot['values'][:5]:keys.add(row['key']);values[row['key'],row['name']]=tuple(row['new'])
                    if phase=='register':raise OSError('synthetic registration failure')
                def prepare(*args):
                    for row in captured['values'][5:]:keys.add(row['key']);values[row['key'],row['name']]=tuple(row['new'])
                    origins={'chrome-extension://'+char*32+'/':tool for tool,char in [('rapido','a'),('columbia','b'),('rituals','c')]}
                    manifests={'p4-native.json':{'mode':'device_collector','origins':origins,
                        'collector_channels':{tool:str(data/'p4-sessions'/(tool+'-collector.json')) for tool in origins.values()}},
                        'p4-native-host.json':{'name':'com.ops.p4.agent','description':'员工机客户端受控采集桥',
                            'path':str(root/'agent.exe'),'type':'stdio','allowed_origins':list(origins)}}
                    for name,value in manifests.items():(data/name).write_bytes((json.dumps(value,ensure_ascii=False,indent=2)+'\n').encode())
                    raise OSError('synthetic prepare failure after partial writes')
                with patch.dict(os.environ,LOCALAPPDATA=str(local)),patch.object(subject.sys,'frozen',True,create=True),\
                     patch.object(subject.sys,'executable',str(setup)),patch.object(subject.WindowsUninstallRegistry,'assert_owned'),\
                     patch('client_layout.registry_value',side_effect=lambda key,name:values.get((key,name))),\
                     patch.object(subject.winreg,'OpenKey',open_key),patch.object(subject.winreg,'CreateKey',create_key),\
                     patch.object(subject.winreg,'SetValueEx',set_value),patch.object(subject.winreg,'DeleteValue',delete_value),\
                     patch.object(subject.winreg,'QueryInfoKey',info),patch.object(subject.winreg,'DeleteKey',delete_key),\
                     patch('client_layout.register_system_entry',register),patch('client_layout.prepare_installed_collectors',prepare):
                    with self.assertRaisesRegex(OSError,'synthetic'):
                        subject.install_with_integration(source,root,upgrading=True,installer_source=setup)
                self.assertEqual(values,before)
                self.assertEqual({name:(data/name).read_bytes() for name in original_files},original_files)
                self.assertEqual(subject.read_record(root/subject.MARKER),old)
                subject.verify_layout(root,old)
                self.assertFalse((root/subject.UPGRADE).exists())
                self.assertTrue(writes,'必须实际执行回退传输断言，不能只跳过注册')

    def test_foreign_entry_or_private_manifest_rejects_before_any_rollback_write(self):
        for kind in ('pointer','manifest'):
            with self.subTest(kind=kind),tempfile.TemporaryDirectory() as temp:
                base=Path(temp);source,record=bundle(base,'one');root=base/'app';subject.install(source,root)
                local=base/'local';data=local/'OpsPlatformAgent/data';data.mkdir(parents=True)
                manifests=[{'name':name,'old':None,'new_sha256':metadata(b'expected')['sha256']}
                           for name in ('p4-native.json','p4-native-host.json')]
                snapshot={'values':[{'key':key,'name':name,'old':None,'new':['expected',subject.winreg.REG_SZ]}
                                    for key,name in subject._REGISTRY_FIELDS], 'manifests':manifests}
                foreign=data/'p4-native.json'
                if kind=='manifest':foreign.write_bytes(b'foreign-do-not-delete')
                with patch.dict(os.environ,LOCALAPPDATA=str(local)),patch('client_layout.registry_value',return_value=('foreign',subject.winreg.REG_SZ)),\
                     patch.object(subject.winreg,'SetValueEx') as write,patch.object(subject.winreg,'DeleteValue') as delete:
                    with self.assertRaises(RuntimeError):subject.restore_integration(snapshot)
                    write.assert_not_called();delete.assert_not_called()
                if kind=='manifest':self.assertEqual(foreign.read_bytes(),b'foreign-do-not-delete')

    def test_foreign_pointer_during_failed_prepare_keeps_durable_journal_and_old_backup(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source,old=bundle(base,'old');new_source,new=bundle(base,'new');root=base/'app'
            subject.install(source,root)
            snapshot={'values':[{'key':key,'name':name,'old':None,'new':['expected',subject.winreg.REG_SZ]}
                for key,name in subject._REGISTRY_FIELDS],
                'manifests':[{'name':name,'old':None,'new_sha256':metadata(b'expected')['sha256']}
                             for name in ('p4-native.json','p4-native-host.json')]}
            with patch.dict(os.environ,LOCALAPPDATA=str(base/'local')),patch('client_layout.registry_value',return_value=('foreign',subject.winreg.REG_SZ)),\
                 patch.object(subject.winreg,'SetValueEx') as write,patch.object(subject.winreg,'DeleteValue') as delete:
                with self.assertRaisesRegex(RuntimeError,'其他程序更改'):
                    subject.apply_layout(new_source,root,upgrade_existing=True,registry=snapshot,
                        finalize=lambda:(_ for _ in ()).throw(OSError('synthetic prepare failure')))
                write.assert_not_called();delete.assert_not_called()
            self.assertTrue((root/subject.UPGRADE).exists())
            subject.verify_layout(root/('layout.previous.'+subject.record_id(old)),old,strict=True)
            subject.verify_layout(root,new)

    def test_corrupt_registry_recovery_values_rejected_before_any_write(self):
        snapshot=[{'key':key,'name':name,'old':None,'new':['expected',subject.winreg.REG_SZ]} for key,name in subject._REGISTRY_FIELDS]
        snapshot[-1]['new']=None
        with patch('client_layout.registry_value',return_value=('expected',subject.winreg.REG_SZ)),\
             patch.object(subject.winreg,'SetValueEx') as write,patch.object(subject.winreg,'DeleteValue') as delete:
            with self.assertRaisesRegex(RuntimeError,'回退值无效'):subject.restore_registry(snapshot)
            write.assert_not_called();delete.assert_not_called()

    def test_installs_verified_shared_runtime_and_keeps_personal_data(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source,record=bundle(base,'one');root=base/'app'
            private=base/'data';private.mkdir();(private/'personal').write_bytes(b'keep')
            self.assertEqual(subject.install(source,root),'安装完成')
            self.assertEqual(subject.read_record(root/subject.MARKER),record)
            subject.verify_layout(root,record)
            inode=(root/'agent.exe').stat().st_ino
            completed=[]
            self.assertEqual(subject.install(source,root,finalize=lambda:completed.append(True)),'已安装')
            self.assertEqual((root/'agent.exe').stat().st_ino,inode)
            self.assertEqual(completed,[True])
            with patch('installer.subprocess.Popen') as start:
                subject.launch_installed(root);start.assert_called_once()
            (root/'_internal/python312.dll').write_bytes(b'changed')
            with patch('installer.subprocess.Popen') as start,self.assertRaises(RuntimeError):subject.launch_installed(root)
            start.assert_not_called();self.assertEqual((private/'personal').read_bytes(),b'keep')

    def test_upgrade_from_real_legacy_shape_retains_old_backups_and_unknown_siblings(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);root=base/'app';old=base/'legacy.exe';old.write_bytes(b'old-onefile')
            subject.install(old,root);previous=subject.read_record(root/subject.MARKER)
            (root/'agent.previous.historical.exe').write_bytes(b'old-history')
            (root/'af-config.json').write_bytes(b'unchanged-af-config')
            source,new=bundle(base,'new')
            self.assertEqual(subject.upgrade(source,root),'升级完成')
            backup=root/('layout.previous.'+subject.record_id(previous))
            self.assertEqual((backup/'agent.exe').read_bytes(),b'old-onefile')
            self.assertEqual(subject.read_record(backup/subject.MARKER),previous)
            subject.verify_layout(root,new)
            self.assertEqual((root/'agent.previous.historical.exe').read_bytes(),b'old-history')
            self.assertEqual((root/'af-config.json').read_bytes(),b'unchanged-af-config')
            subject.uninstall(root)
            self.assertEqual((backup/'agent.exe').read_bytes(),b'old-onefile')
            self.assertTrue((root/'af-config.json').exists())

    def test_interrupted_file_set_phases_restore_whole_previous_layout(self):
        for phase in ('removed','runtime','executable','marker','prepare'):
            with self.subTest(phase=phase),tempfile.TemporaryDirectory() as temp:
                base=Path(temp);source,old=bundle(base,'old');new_source,new=bundle(base,'new');root=base/'app'
                subject.install(source,root)
                recover=subject.recover_upgrade;rename=os.rename;remove=subject.remove_layout;publish=subject.publish_new
                recovery_calls=[]
                def stop_recovery(path):
                    recovery_calls.append(path)
                    if len(recovery_calls)>1:raise RuntimeError('synthetic process stopped before recovery')
                    return recover(path)
                def rename_phase(first,second):
                    result=rename(first,second)
                    if Path(second)==root/('_internal' if phase=='runtime' else 'agent.exe') and phase in ('runtime','executable'):
                        raise OSError('synthetic interrupted rename')
                    return result
                def remove_phase(path,record,**kwargs):
                    result=remove(path,record,**kwargs)
                    if path==root and phase=='removed':raise OSError('synthetic interrupted removal')
                    return result
                def publish_phase(path,data):
                    result=publish(path,data)
                    if path==root/subject.MARKER and phase=='marker':raise OSError('synthetic interrupted marker')
                    return result
                def prepare():
                    if phase=='prepare':raise OSError('synthetic prepare failure')
                with patch('client_layout.recover_upgrade',stop_recovery),patch('client_layout.os.rename',rename_phase),\
                     patch('client_layout.remove_layout',remove_phase),patch('client_layout.publish_new',publish_phase):
                    with self.assertRaises(RuntimeError):subject.apply_layout(new_source,root,upgrade_existing=True,finalize=prepare)
                self.assertTrue((root/subject.UPGRADE).exists())
                recover(root)
                subject.verify_layout(root,old)
                self.assertEqual(subject.read_record(root/subject.MARKER),old)
                self.assertFalse((root/subject.UPGRADE).exists())
                self.assertTrue((root/('layout.previous.'+subject.record_id(old))).is_dir())

    def test_interrupted_rollback_without_active_marker_resumes_on_next_upgrade(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source, old = bundle(base, 'old')
            update, new = bundle(base, 'new')
            root = base/'app'
            subject.install(source, root)
            backup = root/('layout.previous.' + subject.record_id(old))
            copy = subject.copy_layout
            def stop_restore(origin, destination, record, **kwargs):
                if origin == backup and destination == root:
                    raise OSError('rollback interrupted')
                return copy(origin, destination, record, **kwargs)
            def fail_prepare():
                raise OSError('prepare failed')
            with patch.object(subject, 'copy_layout', stop_restore), self.assertRaisesRegex(OSError, 'rollback interrupted'):
                subject.apply_layout(update, root, upgrade_existing=True, finalize=fail_prepare)
            self.assertFalse((root/subject.MARKER).exists())
            self.assertTrue((root/subject.UPGRADE).is_file())
            subject.verify_layout(backup, old, strict=True)
            self.assertEqual(subject.apply_layout(update, root, upgrade_existing=True), '升级完成')
            subject.verify_layout(root, new)
            self.assertFalse((root/subject.UPGRADE).exists())

    def test_initial_install_prepare_failure_removes_only_its_own_file_set(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source,record=bundle(base,'one');root=base/'app';root.mkdir()
            (root/'customer-note').write_bytes(b'keep')
            with self.assertRaisesRegex(RuntimeError,'synthetic'):
                subject.install(source,root,finalize=lambda:(_ for _ in ()).throw(RuntimeError('synthetic prepare failure')))
            self.assertEqual([path.name for path in root.iterdir()],['customer-note'])

    def test_unknown_changed_or_hardlinked_runtime_never_deleted_or_overwritten(self):
        for damage in ('unknown','changed','hardlink','directory'):
            with self.subTest(damage=damage),tempfile.TemporaryDirectory() as temp:
                base=Path(temp);source,old=bundle(base,'old');new_source,_=bundle(base,'new');root=base/'app'
                subject.install(source,root)
                if damage=='unknown':(root/'_internal/foreign').write_bytes(b'keep')
                elif damage=='changed':(root/'_internal/python312.dll').write_bytes(b'changed')
                elif damage=='directory':(root/'_internal/foreign-empty').mkdir()
                else:os.link(root/'_internal/python312.dll',base/'outside-hardlink')
                before={str(path.relative_to(root)):path.read_bytes() for path in root.rglob('*') if path.is_file()}
                with self.assertRaises(RuntimeError):subject.upgrade(new_source,root)
                with self.assertRaises(RuntimeError):subject.uninstall(root)
                after={str(path.relative_to(root)):path.read_bytes() for path in root.rglob('*') if path.is_file()}
                self.assertEqual(after,before)

    def test_uninstall_retry_preserves_marker_and_rejects_a_foreign_marker_before_delete(self):
        class Registry:
            fail=True
            def assert_owned(self):pass
            def unregister(self):
                if self.fail:raise OSError('synthetic registry unavailable')
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source,record=bundle(base,'one');root=base/'app';subject.install(source,root);registry=Registry()
            with self.assertRaises(OSError):subject.uninstall(root,registry)
            self.assertTrue((root/subject.UNINSTALL).exists())
            (root/subject.MARKER).write_text('foreign')
            with self.assertRaises(RuntimeError):subject.uninstall(root,registry)
            (root/subject.MARKER).unlink();registry.fail=False
            subject.uninstall(root,registry)
            self.assertFalse((root/subject.UNINSTALL).exists())

    def test_only_declared_pinned_derived_node_can_survive_prepare_backup_and_uninstall(self):
        raw=b'synthetic-verified-node'
        with patch('client_layout._NODE_BYTES',len(raw)),patch('client_layout._NODE_SHA256',metadata(raw)['sha256']),tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source,record=bundle(base,'old');new_source,new=bundle(base,'new')
            for location,value in ((source,record),(new_source,new)):
                value['optional_files']={subject._NODE_PATH:metadata(raw)}
                (location/subject.PAYLOAD).write_text(json.dumps(value))
            root=base/'app'
            def prepare_node():(root/subject._NODE_PATH).write_bytes(raw)
            subject.install(source,root,finalize=prepare_node)
            subject.upgrade(new_source,root,finalize=prepare_node)
            backup=root/('layout.previous.'+subject.record_id(record))
            self.assertEqual((backup/subject._NODE_PATH).read_bytes(),raw)
            (root/subject._NODE_PATH).write_bytes(b'changed')
            with self.assertRaises(RuntimeError):subject.uninstall(root)
            (root/subject._NODE_PATH).write_bytes(raw)
            subject.uninstall(root)
            self.assertFalse((root/subject._NODE_PATH).exists())
            self.assertEqual((backup/subject._NODE_PATH).read_bytes(),raw)

    def test_thin_cannot_be_used_as_complete_installation_or_cached_uninstaller(self):
        with tempfile.TemporaryDirectory() as temp,patch('client_layout.sys.frozen',True,create=True),patch('client_layout.register_system_entry') as register:
            thin=Path(temp)/'agent.exe';thin.write_bytes(b'thin')
            with self.assertRaisesRegex(RuntimeError,'完整安装载荷'):subject.install_with_integration(thin,Path(temp)/'app')
            register.assert_not_called()
            with patch.object(subject.sys,'_MEIPASS',str(Path(temp)),create=True),patch.object(subject.sys,'argv',['agent.exe','uninstall']),\
                 patch.dict(os.environ,LOCALAPPDATA=temp),patch('installer.uninstall') as remove:
                self.assertEqual(subject.main(payload_source=thin),1)
                remove.assert_not_called()

    def test_installer_shell_imports_no_playwright_or_brand_runtime(self):
        import subprocess,sys
        script="""
import sys,importlib.abc
class Reject(importlib.abc.MetaPathFinder):
 def find_spec(self,fullname,path=None,target=None):
  if fullname.split('.')[0] in ('playwright','p4'):raise AssertionError('installer imported runtime: '+fullname)
sys.meta_path.insert(0,Reject())
import client_layout
assert 'browser_control' not in sys.modules
"""
        subprocess.run([sys.executable,'-B','-c',script],env=dict(os.environ,PYTHONPATH=str(Path(__file__).parent)),check=True,capture_output=True,text=True)

    def test_installer_node_pin_is_exactly_the_original_browser_pin(self):
        from browser_control import _NODE_SHA256
        self.assertEqual(subject._NODE_SHA256,_NODE_SHA256)
        self.assertEqual(subject._NODE_BYTES,99_791_176)

    def test_invalid_manifest_paths_and_optional_files_rejected_before_copy(self):
        for name in ('../foreign','_internal/../foreign','_internal/C:foreign','_internal/CON','_internal/x?y','_internal/a/','_internal/../agent.exe'):
            with self.subTest(name=name),tempfile.TemporaryDirectory() as temp:
                source,record=bundle(Path(temp),'one');record['files'][name]=metadata(b'bad')
                (source/subject.PAYLOAD).write_text(json.dumps(record))
                with self.assertRaises(RuntimeError):subject.install(source,Path(temp)/'app')
        for optional in ({'_internal/arbitrary.exe':metadata(b'bad')},{subject._NODE_PATH:metadata(b'bad')}):
            with self.subTest(optional=optional),tempfile.TemporaryDirectory() as temp:
                source,record=bundle(Path(temp),'one');record['optional_files']=optional
                (source/subject.PAYLOAD).write_text(json.dumps(record))
                with self.assertRaises(RuntimeError):subject.install(source,Path(temp)/'app')

    def test_staging_copy_failure_keeps_previous_layout_and_can_resume_verified_parts(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source,old=bundle(base,'old');new_source,new=bundle(base,'new');root=base/'app'
            subject.install(source,root)
            with patch('client_layout.shutil.copyfileobj',side_effect=OSError('synthetic disk failure')):
                with self.assertRaises(OSError):subject.upgrade(new_source,root)
            subject.verify_layout(root,old)
            self.assertFalse((root/subject.UPGRADE).exists())
            self.assertEqual(subject.upgrade(new_source,root),'升级完成')
            subject.verify_layout(root,new)


if __name__=='__main__':unittest.main()
