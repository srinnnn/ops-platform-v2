"""Multi-file extension preserves legacy executable transactions and old payloads."""
from hashlib import sha256
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import installer
import client_layout

from installer import install, upgrade, uninstall, digest
from review_payload import payload_slot


def release(root, tag):
    root.mkdir(); executable = root/'agent.exe'; executable.write_bytes(tag.encode())
    contents={'runtime/python.exe':b'synthetic-not-an-executable','code/employee-agent/review_child.py':tag.encode()}
    manifest={'format_version':1,'mode':'LOCAL_SYNTHETIC_TEST_ONLY','portal_origin':'https://rscsiyu-sit.baozun.com','playwright':'1.65.3','playwright_overlay_wheel_sha256':'679ef01e2b5af0d46338945614abb1d9243bba6c89a541ea1683140f25582cb4',
        'files':[{'path':name,'bytes':len(raw),'sha256':sha256(raw).hexdigest()} for name,raw in sorted(contents.items())]}
    raw=json.dumps(manifest,sort_keys=True).encode(); expected=sha256(raw).hexdigest(); payload=root/'review-payloads'/payload_slot(expected)
    payload.mkdir(parents=True)
    for name,body in contents.items():
        path=payload/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(body)
    (payload/'package-manifest.json').write_bytes(raw)
    (root/'review-release.json').write_text(json.dumps({'format_version':1,'agent_sha256':digest(executable),'payload_sha256':expected}))
    return executable,payload


def fileset(source):
    internal=source.parent/'_internal';internal.mkdir();(internal/'python312.dll').write_bytes(b'parent-runtime-'+source.read_bytes())
    # Synthetic transaction fixtures do not claim to be a production build
    # with the pinned, complete browser runtime.
    content={'agent.exe':source.read_bytes(),'_internal/python312.dll':(internal/'python312.dll').read_bytes()}
    record={'name':'agent.exe','sha256':digest(source),'files':{
        name:{'sha256':sha256(raw).hexdigest(),'size':len(raw)} for name,raw in content.items()},'optional_files':{}}
    (source.parent/'installation-files.json').write_text(json.dumps(record),encoding='utf-8')
    return record


class ReviewPayloadInstallerTests(unittest.TestCase):
    def test_parallel_verification_propagates_late_hash_and_membership_failures(self):
        import review_payload
        for failure in ('late-hash', 'missing', 'extra', 'duplicate', 'traversal', 'hardlink'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as folder:
                _, payload = release(Path(folder) / 'release', 'fixture')
                manifest = payload / review_payload.MANIFEST
                value = json.loads(manifest.read_bytes())
                for index in range(16):
                    name = f'vendor/part-{index}.bin'; raw = bytes([index]) * 32
                    member = payload / name; member.parent.mkdir(exist_ok=True); member.write_bytes(raw)
                    value['files'].append(dict(path=name, bytes=len(raw), sha256=sha256(raw).hexdigest()))
                if failure == 'duplicate': value['files'].append(value['files'][-1])
                if failure == 'traversal': value['files'][-1]['path'] = 'vendor/../outside.bin'
                raw = json.dumps(value).encode(); manifest.write_bytes(raw); expected = sha256(raw).hexdigest()
                if failure == 'late-hash': (payload / 'vendor/part-15.bin').write_bytes(b'x' * 32)
                if failure == 'missing': (payload / 'vendor/part-15.bin').unlink()
                if failure == 'extra': (payload / 'vendor/unlisted.bin').write_bytes(b'extra')
                if failure == 'hardlink': os.link(payload / 'vendor/part-15.bin', Path(folder) / 'outside-link.bin')
                with self.assertRaises((ValueError, FileNotFoundError)):
                    review_payload.verify_payload(payload, expected)

    def test_installs_exact_pair_and_upgrades_without_removing_older_payload_or_user_data(self):
        with tempfile.TemporaryDirectory() as folder:
            base=Path(folder);first,old=release(base/'first','old');second,new=release(base/'second','new');target=base/'app'
            self.assertEqual(install(first,target),'安装完成');self.assertEqual(install(first,target),'已安装')
            user=base/'data';user.mkdir();(user/'keep.txt').write_text('synthetic-user-data')
            self.assertEqual(upgrade(second,target),'升级完成')
            self.assertEqual((target/'agent.exe').read_bytes(),b'new')
            self.assertTrue((target/'review-payloads'/old.name/'package-manifest.json').is_file())
            self.assertTrue((target/'review-payloads'/new.name/'package-manifest.json').is_file())
            uninstall(target)
            self.assertTrue((user/'keep.txt').is_file());self.assertTrue((target/'review-payloads'/old.name).is_dir())

    def test_onedir_parent_rollback_preserves_both_af_slots_and_original_data(self):
        with tempfile.TemporaryDirectory() as folder:
            base=Path(folder);first,old=release(base/'first','old');second,new=release(base/'second','new')
            before=fileset(first);after=fileset(second);target=base/'app'
            install(first,target);(target/'af-existing.json').write_bytes(b'keep-configuration')
            def failed(source,root,**options):
                return client_layout.apply_layout(source,root,upgrade_existing=True,
                    finalize=lambda:(_ for _ in ()).throw(RuntimeError('synthetic prepare failed')))
            with patch.object(client_layout,'install_with_integration',side_effect=failed),self.assertRaisesRegex(RuntimeError,'synthetic prepare failed'):
                installer.install_product(second,target,upgrading=True)
            client_layout.verify_layout(target,before)
            self.assertEqual((target/'agent.exe').read_bytes(),b'old')
            for payload in (old,new):self.assertTrue((target/'review-payloads'/payload.name/'package-manifest.json').is_file())
            self.assertEqual((target/'af-existing.json').read_bytes(),b'keep-configuration')
            self.assertFalse((target/installer.UPGRADE).exists())
            self.assertEqual(upgrade(second,target),'升级完成');client_layout.verify_layout(target,after)
            uninstall(target)
            for payload in (old,new):self.assertTrue((target/'review-payloads'/payload.name).is_dir())
            self.assertEqual((target/'af-existing.json').read_bytes(),b'keep-configuration')

    def test_committed_product_upgrade_removes_only_verified_obsolete_programs(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            first, old = release(base/'first', 'old')
            second, new = release(base/'second', 'new')
            fileset(first)
            after = fileset(second)
            home = base/'OpsPlatformAgent'
            root = home/'app'
            installer.install_product(first, root)
            private = home/'data'/'credentials.json'
            private.parent.mkdir()
            private.write_bytes(b'keep')
            stale = root/('agent.previous.' + digest(first) + '.exe')
            stale.write_bytes(first.read_bytes())
            old_cache = home/('uninstaller-' + digest(first) + '.exe')
            old_cache.write_bytes(first.read_bytes())
            cache = home/('uninstaller-' + digest(second) + '.exe')
            cache.write_bytes(second.read_bytes())
            command = installer.subprocess.list2cmdline([str(cache), 'uninstall'])
            with patch.object(client_layout, 'registry_value', return_value=(command, installer.winreg.REG_SZ)):
                self.assertEqual(installer.install_product(second, root, upgrading=True, installer_source=second), '升级完成')
            client_layout.verify_layout(root, after)
            self.assertFalse(stale.exists() or old_cache.exists() or (root/'review-payloads'/old.name).exists())
            self.assertFalse(list(root.glob('layout.previous.*')))
            self.assertEqual(private.read_bytes(), b'keep')
            self.assertEqual(cache.read_bytes(), second.read_bytes())
            self.assertTrue((root/'review-payloads'/new.name/'runtime/python.exe').is_file())

    def test_reinstall_with_incomplete_backup_and_retained_payload(self):
        for changed in (False, True):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as folder:
                base = Path(folder)
                old, previous = release(base/'old', 'old')
                new, current = release(base/'new', 'new')
                record = fileset(old)
                expected = fileset(new)
                root = base/'app'
                install(old, root)
                backup = root/('layout.previous.' + client_layout.record_id(record))
                client_layout.copy_layout(root, backup, record, backup=True)
                (backup/installer.APP).unlink()
                dll = backup/'_internal/python312.dll'
                if changed:
                    dll.write_bytes(b'foreign')
                uninstall(root)
                self.assertFalse((root/installer.MARKER).exists())
                cache = base/('uninstaller-' + digest(new) + '.exe')
                cache.write_bytes(new.read_bytes())
                result = installer.install_product(new, root)
                client_layout.verify_layout(root, expected)
                self.assertEqual(cache.read_bytes(), new.read_bytes())
                self.assertTrue((root/'review-payloads'/current.name).exists())
                self.assertFalse((root/'review-payloads'/previous.name).exists())
                if changed:
                    self.assertIn('部分旧程序未能清理', result)
                    self.assertEqual(dll.read_bytes(), b'foreign')
                else:
                    self.assertEqual(result, '安装完成')
                    self.assertFalse(backup.exists())

    def test_same_layout_registration_failure_then_retry_does_not_replace_files(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            source, _ = release(base/'same', 'same')
            record = fileset(source)
            root = base/'app'
            install(source, root)
            with patch.object(client_layout, 'remove_layout', side_effect=AssertionError), \
                 patch.object(client_layout, 'copy_layout', side_effect=AssertionError):
                with self.assertRaisesRegex(OSError, 'interrupted'):
                    client_layout.apply_layout(source.parent, root, upgrade_existing=True,
                        finalize=lambda: (_ for _ in ()).throw(OSError('interrupted')))
                self.assertFalse((root/installer.UPGRADE).exists())
                self.assertEqual(installer.install_product(source, root, upgrading=True), '已安装')
                client_layout.verify_layout(root, record)

    def test_post_commit_cleanup_interruption_is_retried(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            source, _ = release(base/'new', 'new')
            record = fileset(source)
            root = base/'app'
            stage = root/('layout.stage.' + client_layout.record_id(record))
            unlink = Path.unlink
            def locked(path, *args, **kwargs):
                if path == stage/installer.MARKER:
                    raise PermissionError()
                return unlink(path, *args, **kwargs)
            with patch.object(Path, 'unlink', locked):
                self.assertIn('部分旧程序未能清理', installer.install_product(source, root))
            self.assertFalse((root/installer.UPGRADE).exists())
            client_layout.verify_layout(root, record)
            self.assertEqual(installer.install_product(source, root, upgrading=True), '已安装')
            self.assertFalse(stage.exists())

    def test_interrupted_cache_copy_can_be_retried(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            setup = base/'setup.exe'
            setup.write_bytes(b'complete')
            cache = base/('uninstaller-' + digest(setup) + '.exe')
            def interrupted(src, out):
                out.write(src.read(1))
                raise OSError('interrupted')
            from unittest.mock import Mock
            registry = Mock()
            with patch.object(installer.shutil, 'copyfileobj', interrupted), self.assertRaises(OSError):
                installer.register_system_entry(base/'app', setup, registry)
            self.assertFalse(cache.exists())
            registry.register.assert_not_called()
            installer.register_system_entry(base/'app', setup, registry)
            registry.register.assert_called_once_with(cache)
            self.assertEqual(cache.read_bytes(), setup.read_bytes())

    def test_changed_or_linked_files_survive_product_cleanup(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            first, old = release(base/'first', 'old')
            second, _ = release(base/'second', 'new')
            fileset(first)
            after = fileset(second)
            root = base/'app'
            installer.install_product(first, root)
            foreign = root/'review-payloads'/old.name/'user.txt'
            changed = root/('agent.previous.' + '0'*64 + '.exe')
            linked = root/('agent.previous.' + digest(first) + '.exe')
            os.link(first, linked)
            foreign.write_bytes(b'keep')
            changed.write_bytes(b'keep')
            self.assertIn('部分旧程序未能清理', installer.install_product(second, root, upgrading=True))
            client_layout.verify_layout(root, after)
            self.assertEqual(foreign.read_bytes(), b'keep')
            self.assertEqual(changed.read_bytes(), b'keep')
            self.assertTrue(linked.samefile(first))

    def test_overlapping_install_cannot_remove_another_installers_payload(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            first, _ = release(base/'first', 'old')
            second, _ = release(base/'second', 'new')
            third, _ = release(base/'third', 'concurrent')
            fileset(first)
            after = fileset(second)
            fileset(third)
            root = base/'app'
            installer.install_product(first, root)
            cleanup = installer._cleanup_after_upgrade

            def overlap(*args):
                with patch.object(installer, '_cleanup_after_upgrade', return_value=True):
                    with self.assertRaisesRegex(RuntimeError, '正在处理'):
                        installer.install_product(third, root, upgrading=True)
                return cleanup(*args)

            with patch.object(installer, '_cleanup_after_upgrade', side_effect=overlap):
                self.assertEqual(installer.install_product(second, root, upgrading=True), '升级完成')
            client_layout.verify_layout(root, after)

    def test_changed_new_payload_rejects_before_touching_old_installation(self):
        with tempfile.TemporaryDirectory() as folder:
            base=Path(folder);first,_=release(base/'first','old');second,payload=release(base/'second','new');target=base/'app'
            install(first,target);before=(target/'installation.json').read_bytes()
            (payload/'code/employee-agent/review_child.py').write_bytes(b'changed')
            with self.assertRaises(ValueError):upgrade(second,target)
            self.assertEqual((target/'agent.exe').read_bytes(),b'old');self.assertEqual((target/'installation.json').read_bytes(),before)

    def test_unrecognized_existing_payload_is_preserved_and_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            base=Path(folder);source,payload=release(base/'release','candidate');target=base/'app'
            installed=target/'review-payloads'/payload.name;installed.mkdir(parents=True);unknown=installed/'unknown.txt';unknown.write_text('keep')
            with self.assertRaises((ValueError,OSError)):install(source,target)
            self.assertEqual(unknown.read_text(),'keep');self.assertFalse((target/'agent.exe').exists())


if __name__=='__main__':unittest.main()
