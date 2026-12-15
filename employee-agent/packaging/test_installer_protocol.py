"""In-memory HKCU only; never registers a real protocol or launches a client."""
from copy import deepcopy
import json
import os
from pathlib import Path
import tempfile
import unittest
import sys
from unittest.mock import patch
import installer
import review_startup


class Key:
    def __init__(self, path): self.path = path
    def __enter__(self): return self
    def __exit__(self, *_): pass


class Registry:
    HKEY_CURRENT_USER = 'HKCU'
    REG_SZ, REG_DWORD = 1, 4
    KEY_QUERY_VALUE, KEY_SET_VALUE = 1, 2
    def __init__(self): self.keys = {}; self.writes = 0
    def OpenKey(self, hive, path, reserved=0, access=None):
        assert hive == self.HKEY_CURRENT_USER
        if path not in self.keys: raise FileNotFoundError(path)
        return Key(path)
    def CreateKey(self, hive, path):
        assert hive == self.HKEY_CURRENT_USER
        self.keys.setdefault(path, {})
        return Key(path)
    def CreateKeyEx(self, hive, path, reserved, access):
        return self.CreateKey(hive, path)
    def DeleteValue(self, key, name):
        del self.keys[key.path][name]
    def SetValueEx(self, key, name, unused, kind, value):
        self.writes += 1; self.keys[key.path][name] = (value, kind)
    def QueryValueEx(self, key, name):
        if name not in self.keys[key.path]: raise FileNotFoundError(name)
        return self.keys[key.path][name]
    def children(self, key):
        prefix = key.path + '\\'
        return sorted({path[len(prefix):].split('\\')[0] for path in self.keys if path.startswith(prefix)})
    def QueryInfoKey(self, key): return len(self.children(key)), len(self.keys[key.path]), 0
    def EnumValue(self, key, i):
        name, (value, kind) = list(self.keys[key.path].items())[i]; return name, value, kind
    def EnumKey(self, key, i): return self.children(key)[i]
    def DeleteKey(self, hive, path):
        if path not in self.keys: raise FileNotFoundError(path)
        if self.children(Key(path)): raise OSError('nonempty')
        del self.keys[path]


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(); self.addCleanup(self.folder.cleanup)
        self.base = Path(self.folder.name); self.root = self.base/'installation with spaces'
        self.source = self.base/'source.exe'; self.source.write_bytes(b'synthetic-client')
        installer.install(self.source, self.root)
        self.registry = Registry(); self.patch = patch.object(installer, 'winreg', self.registry)
        self.patch.start(); self.addCleanup(self.patch.stop)
        # Uninstall delegates startup cleanup to a separately imported module.
        startup_patch = patch.object(review_startup, 'winreg', self.registry)
        startup_patch.start(); self.addCleanup(startup_patch.stop)
        # The layout uninstaller also checks ownership of the browser host.
        layout_patch = patch('client_layout.winreg', self.registry)
        layout_patch.start(); self.addCleanup(layout_patch.stop)
        self.notify_patch = patch.object(installer, 'notify_protocol_associations')
        self.notify = self.notify_patch.start(); self.addCleanup(self.notify_patch.stop)

    def test_new_protocol_preserves_existing_legacy_helper_and_notifies_only_after_own_change(self):
        legacy = r'Software\Classes\ops-anf-employee'
        self.registry.keys[legacy] = {'PublisherMarker': ('legacy-helper', 1)}
        self.registry.keys[legacy+r'\shell\open\command'] = {'': ('legacy-helper.exe "%1"', 1)}
        before = deepcopy(self.registry.keys)
        protocol = installer.WindowsReviewProtocolRegistry(self.root)
        self.assertEqual(protocol.key, r'Software\Classes\ops-p4-review')
        protocol.register(); self.notify.assert_called_once_with()
        protocol.register(); self.notify.assert_called_once_with()
        protocol.unregister(); self.assertEqual(self.notify.call_count, 2)
        self.assertEqual(self.registry.keys, before)

    def test_unowned_common_protocol_is_not_modified_or_announced(self):
        self.registry.keys[installer.WindowsReviewProtocolRegistry.key] = {'PublisherMarker': ('foreign', 1)}
        before = deepcopy(self.registry.keys)
        with self.assertRaises(RuntimeError):
            installer.WindowsReviewProtocolRegistry(self.root).register()
        self.assertEqual(self.registry.keys, before); self.notify.assert_not_called()

    def test_actual_installed_exe_quoted_with_single_url_argument_and_idempotent_registration(self):
        protocol = installer.WindowsReviewProtocolRegistry(self.root); protocol.register()
        command = self.registry.keys[protocol.key+r'\shell\open\command'][''][0]
        self.assertEqual(command, '"'+str(self.root/'agent.exe')+'" --review-url "%1"')
        before = self.registry.writes; protocol.register(); self.assertEqual(self.registry.writes, before)
        self.assertTrue(protocol.assert_owned())

    def test_frozen_cli_installs_upgrades_and_removes_both_owned_entries(self):
        bundle = self.base/'bundle'; bundle.mkdir(); (bundle/'agent.exe').write_bytes(b'first')
        local = self.base/'cli-user'
        desktop = self.base/'重定向桌面 & 空格'
        desktop.mkdir()
        link = desktop/'OPS 员工机客户端.lnk'
        folders = {0x10:desktop, 0x1c:local}
        with patch.object(installer, '_shell_folder', side_effect=folders.__getitem__), \
                patch.object(sys, 'frozen', True, create=True), patch.object(sys, '_MEIPASS', str(bundle), create=True), patch.dict(installer.os.environ, {'LOCALAPPDATA':str(local)}):
            for action in ('install', 'upgrade', 'uninstall'):
                if action == 'upgrade': (bundle/'agent.exe').write_bytes(b'second')
                with patch.object(sys, 'argv', ['setup', action]): self.assertEqual(installer.main(installer_source=self.source),0)
                root=local/'OpsPlatformAgent/app'
                if action != 'uninstall':
                    self.assertTrue(installer.WindowsReviewProtocolRegistry(root).assert_owned())
                    self.assertEqual(list(desktop.iterdir()), [link])
                    if action == 'install':
                        original = link.read_bytes()
                    else:
                        self.assertEqual(link.read_bytes(), original)
                    installer.subprocess.run([
                        'powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
                        '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK); '
                        'if ($s.TargetPath -ne $env:TEST_EXE -or $s.Arguments) {exit 1}'
                    ], check=True, timeout=15, creationflags=installer.subprocess.CREATE_NO_WINDOW,
                        env=dict(os.environ, TEST_LINK=str(link), TEST_EXE=str(root/'agent.exe')))
                else:
                    self.assertEqual(list(desktop.iterdir()), [])
            self.assertEqual(self.registry.keys,{})

    def test_desktop_upgrade_repairs_missing_link_and_preserves_other_files(self):
        local = self.base/'local'
        root = local/'OpsPlatformAgent/app'
        root.mkdir(parents=True)
        (root/'agent.exe').write_bytes(b'synthetic')
        desktop = self.base/'mock desktop'
        desktop.mkdir()
        link = desktop/installer.SHORTCUT_NAME
        with patch.object(sys, 'frozen', True, create=True), \
                patch.object(installer, '_shell_folder', side_effect={0x10:desktop, 0x1c:local}.__getitem__), \
                patch.object(installer, '_install_product', return_value='ok'):
            self.assertEqual(installer.install_product(self.source, root, upgrading=True), 'ok')
            self.assertTrue(link.is_file())
            link.write_bytes(b'unrelated')
            self.assertNotEqual(installer.install_product(self.source, root, upgrading=True), 'ok')
            self.assertEqual(link.read_bytes(), b'unrelated')
            installer._desktop_result(root, 'ok', remove=True)
            self.assertEqual(link.read_bytes(), b'unrelated')

    def test_nonstandard_root_never_looks_up_desktop(self):
        with patch.object(sys, 'frozen', True, create=True), \
                patch.object(installer, '_shell_folder', side_effect={0x1c:self.base}.__getitem__), \
                patch.object(installer.subprocess, 'run') as run:
            self.assertEqual(installer._desktop_result(self.root, 'ok'), 'ok')
            run.assert_not_called()

    def test_frozen_cli_foreign_protocol_rejects_before_installing_files(self):
        bundle=self.base/'bundle';bundle.mkdir();(bundle/'agent.exe').write_bytes(b'synthetic')
        local=self.base/'fresh-cli-user'
        key=installer.WindowsReviewProtocolRegistry.key
        self.registry.keys[key]={'PublisherMarker':('other-application',1)}
        before=deepcopy(self.registry.keys)
        with patch.object(sys,'frozen',True,create=True),patch.object(sys,'_MEIPASS',str(bundle),create=True),patch.object(sys,'argv',['setup','install']),patch.dict(installer.os.environ,{'LOCALAPPDATA':str(local)}):
            self.assertEqual(installer.main(),1)
        self.assertFalse((local/'OpsPlatformAgent/app').exists())
        self.assertEqual(self.registry.keys,before)

    def test_foreign_changed_incomplete_and_extra_content_are_never_overwritten_or_deleted(self):
        for damage in ('foreign', 'command', 'path', 'missing', 'extra'):
            with self.subTest(damage=damage):
                self.registry.keys = {}; protocol = installer.WindowsReviewProtocolRegistry(self.root); protocol.register()
                if damage == 'foreign': self.registry.keys[protocol.key]['PublisherMarker'] = ('foreign', 1)
                elif damage == 'command': self.registry.keys[protocol.key+r'\shell\open\command'][''] = ('other.exe "%1"', 1)
                elif damage == 'path': self.registry.keys[protocol.key]['Executable'] = ('other.exe', 1)
                elif damage == 'missing': del self.registry.keys[protocol.key+r'\shell\open\command']
                else: self.registry.keys[protocol.key+r'\foreign'] = {'keep': ('data', 1)}
                before = deepcopy(self.registry.keys)
                with self.assertRaises(RuntimeError): protocol.register()
                with self.assertRaises(RuntimeError): installer.uninstall(self.root, installer.WindowsUninstallRegistry(self.root))
                self.assertEqual(before, self.registry.keys); self.assertTrue((self.root/'agent.exe').is_file())

    def test_other_installation_cannot_take_over_same_product_protocol(self):
        installer.WindowsReviewProtocolRegistry(self.root).register()
        other = self.base/'other'; installer.install(self.source, other)
        with self.assertRaises(RuntimeError): installer.WindowsReviewProtocolRegistry(other).register()

    def test_pending_or_modified_installation_is_not_registered(self):
        for name in (installer.UPGRADE, installer.UNINSTALL):
            pending = self.root/name; pending.write_text('unknown')
            with self.assertRaises(RuntimeError): installer.WindowsReviewProtocolRegistry(self.root).register()
            pending.unlink()
        (self.root/'agent.exe').write_bytes(b'modified')
        with self.assertRaises(RuntimeError): installer.WindowsReviewProtocolRegistry(self.root).register()
        self.assertEqual(self.registry.keys, {})

    def pending_layout(self):
        runtime=self.root/'_internal/runtime.dll';runtime.parent.mkdir(exist_ok=True);runtime.write_bytes(b'runtime')
        files={name:{'sha256':installer.digest(self.root/name),'size':(self.root/name).stat().st_size}
               for name in ('agent.exe','_internal/runtime.dll')}
        record={'name':'agent.exe','sha256':files['agent.exe']['sha256'],'files':files,'optional_files':{}}
        (self.root/installer.MARKER).write_text(json.dumps(record))
        (self.root/installer.UPGRADE).write_text(json.dumps({'fileset':True,'old':None,'new':record}))
        return record

    def check_startup_uninstall(self, interrupted):
        self.pending_layout()
        (self.root/installer.UPGRADE).unlink()
        registered = review_startup.Startup(Path(str(self.root).lower())/'agent.exe')
        registered.enable('a'*64)
        root = self.root.with_name(self.root.name.upper())
        registry = installer.WindowsUninstallRegistry(root)
        if interrupted:
            with patch.object(self.registry, 'DeleteValue', side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    installer.uninstall(root, registry)
            self.assertTrue((root/installer.UNINSTALL).exists())
            self.assertFalse((root/installer.APP).exists())
            self.assertEqual(registered.current(), 'a'*64)
        installer.uninstall(root, registry)
        self.assertIsNone(registered.current())
        self.assertFalse((root/installer.UNINSTALL).exists())
        self.assertFalse((root/installer.APP).exists())

    def test_host_removal_requires_owned_config_and_executable(self):
        import client_layout
        host = self.base/'OpsPlatformAgent/data/p4-native-host.json'
        host.parent.mkdir(parents=True)
        exe = str(self.root/installer.APP)
        self.pending_layout()
        (self.root/installer.UPGRADE).unlink()
        with patch.dict(os.environ, LOCALAPPDATA=str(self.base)):
            for pointer, program, kind in [(str(host)+'.other',exe,1),(str(host),exe+' --other',1),
                                           (str(host),exe,4),(str(host),exe.replace('agent.exe',r'.\agent.exe'),1)]:
                self.registry.keys[client_layout._HOST]={'':(pointer,kind)}
                host.write_text(json.dumps({'path':program}),encoding='utf8')
                client_layout.remove_owned_collectors(self.root)
                self.assertIn(client_layout._HOST, self.registry.keys)
            self.registry.keys[client_layout._HOST]={'':(str(host).upper(),1)}
            host.write_text(json.dumps({'path':exe.upper()}),encoding='utf8')
            installer.uninstall(self.root,installer.WindowsUninstallRegistry(self.root))
            self.assertNotIn(client_layout._HOST,self.registry.keys)
            self.assertTrue(host.is_file())

    def test_layout_uninstall_enabled_startup_case_only(self):
        self.check_startup_uninstall(False)

    def test_layout_retry_after_startup_removal_interrupted(self):
        self.check_startup_uninstall(True)

    def test_foreign_startup_preserved(self):
        app = review_startup.Startup(self.root/'agent.exe')
        binding = 'a'*64
        app.enable(binding)
        entry = self.registry.keys[review_startup._KEY]
        value = app.prefix + binding
        for foreign in (value.replace('agent.exe','other.exe'), value.replace('agent.exe','..\\other\\agent.exe'),
                        value.replace('agent.exe','.\\agent.exe'), value.replace('agent.exe','AGENT~1.EXE'),
                        value.replace('\\','/'), value.replace('"',''), value.replace('--background','--BACKGROUND'),
                        value.replace(' --','  --'), value+' ', value+'\n', value+' --extra',
                        app.prefix + 'A'*64, value[:-1], value.replace('installation','ınstallation')):
            with self.subTest(foreign=foreign):
                entry[review_startup._NAME] = (foreign, self.registry.REG_SZ)
                with self.assertRaisesRegex(ValueError, 'STARTUP_ENTRY_NOT_OWNED'):
                    app.disable()
                self.assertEqual(entry[review_startup._NAME][0], foreign)

    def test_pending_layout_registration_checks_full_target_once(self):
        import client_layout
        record=self.pending_layout()
        with patch.object(client_layout,'verify_layout',wraps=client_layout.verify_layout) as verify:
            installer.WindowsReviewProtocolRegistry(self.root).register()
        verify.assert_called_once_with(self.root,record)
        self.assertTrue(self.registry.keys)

    def test_pending_layout_registration_rejects_tamper_links_and_wrong_journal_before_any_write(self):
        for damage in ('same_size_bytes','hardlink','wrong_marker','legacy_journal','uninstall'):
            with self.subTest(damage=damage):
                self.registry.keys={};self.registry.writes=0
                pending=self.root/installer.UNINSTALL;pending.unlink(missing_ok=True)
                runtime=self.root/'_internal/runtime.dll';runtime.unlink(missing_ok=True)
                record=self.pending_layout()
                if damage=='same_size_bytes':runtime.write_bytes(b'changed')
                elif damage=='hardlink':
                    other=self.base/'linked-runtime';other.write_bytes(b'runtime');runtime.unlink();os.link(other,runtime)
                elif damage=='wrong_marker':
                    changed=deepcopy(record);changed['files']['_internal/runtime.dll']['size']=99
                    (self.root/installer.MARKER).write_text(json.dumps(changed))
                elif damage=='legacy_journal':(self.root/installer.UPGRADE).write_text(json.dumps({'old':'a'*64,'new':'b'*64}))
                else:pending.write_text('{}')
                with self.assertRaises(RuntimeError):installer.WindowsReviewProtocolRegistry(self.root).register()
                self.assertEqual(self.registry.writes,0);self.assertEqual(self.registry.keys,{})

    def test_upgrade_stable_path_and_uninstall_only_remove_owned_entries_preserving_data(self):
        registry = installer.WindowsUninstallRegistry(self.root)
        registry.register(self.base/'synthetic-uninstaller.exe')
        personal = self.root/'personal.txt'; personal.write_text('preserve')
        self.source.write_bytes(b'new-client'); installer.upgrade(self.source, self.root)
        registry.register(self.base/'synthetic-uninstaller.exe')
        self.assertTrue(registry.protocol.assert_owned())
        installer.uninstall(self.root, registry)
        self.assertEqual(self.registry.keys, {}); self.assertEqual(personal.read_text(), 'preserve')

    def test_partial_registry_removal_remains_unknown_and_preserves_pending_uninstall(self):
        registry = installer.WindowsUninstallRegistry(self.root); registry.register(self.base/'uninstaller.exe')
        original = self.registry.DeleteKey
        def fail(hive, path):
            if path.endswith(r'\shell\open'): raise OSError('synthetic registry failure')
            original(hive, path)
        with patch.object(self.registry, 'DeleteKey', side_effect=fail):
            with self.assertRaises(OSError): installer.uninstall(self.root, registry)
        self.assertTrue((self.root/installer.UNINSTALL).is_file())
        before = deepcopy(self.registry.keys)
        with self.assertRaises(RuntimeError): installer.uninstall(self.root, registry)
        self.assertEqual(before, self.registry.keys)


if __name__ == '__main__': unittest.main()
