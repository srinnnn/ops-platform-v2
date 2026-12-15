"""Offline size limit, native entry and authenticated directory transport."""
import importlib.util
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

import installer
import build_compact_installer as compact
from build_compact_installer import enforce_size, MAX_INSTALLER_BYTES, container_script, nsis_string
from slim_transport import restore_directory, digest
from test_slim_transport import archive_at


class DistributionNameTests(unittest.TestCase):
    def test_both_names_follow_binary_version(self):
        with patch.object(compact, 'VERSION', '1.2.3'):
            self.assertEqual(compact.distribution_paths(Path('dist')), (
                Path('dist/OpsEmployeeAgentSetup-1.2.3-Compact.exe'),
                Path('dist/员工机客户端-1.2.3-完整离线60M版.zip')))


def native_entry():
    spec = importlib.util.spec_from_file_location('native_under_test', Path(__file__).with_name('native_setup_entry.py'))
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {'slim_transport_metadata':types.SimpleNamespace(TRANSPORT_LAYOUT_SHA256='0'*64)}):
        spec.loader.exec_module(module)
    return module


def directory_at(root):
    archive, sha, exe = archive_at(root)
    source = root / 'source'
    source.mkdir()
    with tarfile.open(archive, 'r:xz') as tar:
        for member in tar:
            path = source / member.name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(tar.extractfile(member).read())
    return source, digest(source/'layout.json'), exe


class CompactInstallerTests(unittest.TestCase):
    def shell_at(self,root):
        import tkinter,shutil
        library=Path(tkinter.Tcl().eval('info library'))
        shell=root/'shell'
        shutil.copytree(library/'tzdata',shell/'_internal/_tcl_data/tzdata')
        for name in ('_internal/_tcl_data/clock.tcl','_internal/_tcl_data/encoding/cp936.enc',
                     '_internal/_tk_data/ttk/clamTheme.tcl','review-payloads/af/_tcl_data/tzdata/Europe/London','OpsEmployeeAgentSetup.exe'):
            path=shell/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(b'untouched-fixture')
        return shell

    def test_shell_tz_trim_reuses_parent_six_and_preserves_all_other_bytes(self):
        from build import _PARENT_TCL_ZONES
        with tempfile.TemporaryDirectory() as temp:
            shell=self.shell_at(Path(temp))
            before={p.relative_to(shell).as_posix():p.read_bytes() for p in shell.rglob('*') if p.is_file()}
            removed=compact.trim_shell_timezones(shell)
            after={p.relative_to(shell).as_posix():p.read_bytes() for p in shell.rglob('*') if p.is_file()}
            prefix='_internal/_tcl_data/tzdata/'
            expected={name:raw for name,raw in before.items() if not name.startswith(prefix) or name.removeprefix(prefix) in _PARENT_TCL_ZONES}
            self.assertEqual(after,expected)
            self.assertEqual(removed,len(before)-len(after))
            self.assertEqual({n.removeprefix(prefix) for n in after if n.startswith(prefix)},set(_PARENT_TCL_ZONES))
            transport=Path(temp)/'transport';transport.mkdir();archive=transport/'release.tar';archive.write_bytes(b'unchanged-transport')
            script=container_script(shell,transport,Path(temp)/'setup.exe')
            self.assertEqual(script.count('File /oname='),len(after)+1)
            self.assertIn('File /oname=Shanghai',script)
            self.assertNotIn('File /oname=New_York',script)
            self.assertLess(script.index('File /oname=release.tar'),script.index('skip_transport:'))
            self.assertLess(script.index('File /oname=OpsEmployeeAgentSetup.exe'),script.index('CreateProcessW'))
            self.assertEqual(archive.read_bytes(),b'unchanged-transport')

    def test_missing_or_changed_retained_timezone_refuses_before_deleting(self):
        for kind in ('missing','changed','hardlink'):
            with self.subTest(kind=kind),tempfile.TemporaryDirectory() as temp:
                root=Path(temp);shell=self.shell_at(root);target=shell/'_internal/_tcl_data/tzdata/Asia/Shanghai'
                if kind=='missing':target.unlink()
                elif kind=='changed':target.write_bytes(b'changed')
                else:
                    import os
                    os.link(target,root/'shared-file')
                before={p.relative_to(shell).as_posix():p.read_bytes() for p in shell.rglob('*') if p.is_file()}
                with self.assertRaises((ValueError,RuntimeError)):compact.trim_shell_timezones(shell)
                self.assertEqual(before,{p.relative_to(shell).as_posix():p.read_bytes() for p in shell.rglob('*') if p.is_file()})

    def test_actual_shell_trim_keeps_original_tcl_clock_chinese_theme_and_buttons(self):
        import shutil
        from test_build_layout import TclResourceScopeTests
        original=TclResourceScopeTests()
        def shell_rows(rows):
            with tempfile.TemporaryDirectory() as temp:
                shell=Path(temp)/'shell'
                for name,source,_ in rows:
                    target=shell/'_internal'/name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(source,target)
                compact.trim_shell_timezones(shell)
                return [row for row in rows if (shell/'_internal'/row[0]).is_file()]
        original.filtered_data=shell_rows
        original.test_actual_trimmed_tcl_local_utc_shanghai_aliases_chinese_theme_and_after()

    def test_directory_matches_original_bytes_without_changing_source(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); source, sha, exe = directory_at(root)
            before = {p.relative_to(source).as_posix():digest(p) for p in source.rglob('*') if p.is_file()}
            dest = root/'dest'; dest.mkdir()
            restore_directory(source, sha, dest)
            self.assertEqual((dest/'agent.exe').read_bytes(), exe)
            self.assertEqual(before, {p.relative_to(source).as_posix():digest(p) for p in source.rglob('*') if p.is_file()})

    def test_bad_layout_or_blob_does_not_write_outputs(self):
        for bad in ('layout', 'blob', 'extra'):
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as temp:
                root = Path(temp); source, sha, _ = directory_at(root)
                if bad == 'layout': (source/'layout.json').write_bytes(b'{}')
                if bad == 'blob': next((source/'blobs').iterdir()).write_bytes(b'changed')
                if bad == 'extra': (source/'extra').write_bytes(b'extra')
                dest = root/'dest'; dest.mkdir()
                with self.assertRaises(ValueError): restore_directory(source, sha, dest)
                self.assertEqual(list(dest.iterdir()), [])

    def test_foreign_destination_is_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); source, sha, _ = directory_at(root)
            dest = root/'dest'; dest.mkdir(); (dest/'keep').write_bytes(b'keep')
            with self.assertRaises(ValueError): restore_directory(source, sha, dest)
            self.assertEqual((dest/'keep').read_bytes(), b'keep')

    def test_size_limit_uses_decimal_bytes_and_includes_exe(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/'size.exe'
            with path.open('wb') as out: out.truncate(MAX_INSTALLER_BYTES-1)
            self.assertEqual(enforce_size(path), 59_999_999)
            with path.open('r+b') as out: out.truncate(MAX_INSTALLER_BYTES)
            with self.assertRaisesRegex(ValueError, 'INSTALLER_SIZE_LIMIT'): enforce_size(path)

    def test_native_argument_validation_and_uninstall_skips_payload(self):
        entry = native_entry()
        for args in (['setup'], ['setup','--container','relative.exe'], ['setup','--container','C:/a.exe','install','upgrade']):
            with self.assertRaises(ValueError): entry.container_arguments(args)
        with tempfile.TemporaryDirectory() as temp:
            container = Path(temp)/'container.exe'; container.write_bytes(b'synthetic')
            with patch.object(sys, 'argv', ['setup','--container',str(container),'uninstall']), \
                    patch.object(entry, 'restore_directory') as restore, patch.object(installer, 'main', return_value=0) as main:
                self.assertEqual(entry.main(), 0)
                restore.assert_not_called()
                main.assert_called_once_with(installer_source=container)

    def test_native_gui_is_lazy_and_passes_outer_self_contained_exe(self):
        entry = native_entry()
        with tempfile.TemporaryDirectory() as temp:
            container = Path(temp)/'container.exe'; container.write_bytes(b'synthetic')
            with patch.object(sys, 'argv', ['setup','--container',str(container)]), \
                    patch.object(entry, 'restore_directory') as restore, patch.object(installer, 'main', return_value=0) as main:
                self.assertEqual(entry.main(), 0)
                restore.assert_not_called()
                self.assertEqual(main.call_args.kwargs['installer_source'], container)
                self.assertTrue(callable(main.call_args.kwargs['prepare_source']))

    def test_registry_source_is_complete_container_not_temporary_onedir_exe(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict('os.environ', {'LOCALAPPDATA':temp}), \
                patch.object(sys, 'argv', ['ui.exe','install']), patch.object(sys, 'frozen', True, create=True), \
                patch.object(installer, 'install', return_value='ok'), patch.object(installer, 'WindowsUninstallRegistry', autospec=True) as registry, \
                patch.object(installer, 'register_system_entry') as register:
            source = Path(temp)/'outer.exe'
            self.assertEqual(installer.main(prepare_source=Mock(return_value=Path(temp)/'agent.exe'), installer_source=source),0)
            self.assertEqual(register.call_args.args[1], source)

    def test_nsis_has_no_network_admin_or_shell_and_only_allowed_actions(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp); shell=root/'ui'; transport=root/'transport'
            shell.mkdir(); transport.mkdir()
            (shell/'OpsEmployeeAgentSetup.exe').write_bytes(b'synthetic')
            (transport/'layout.json').write_bytes(b'{}')
            script=container_script(shell, transport, root/'out.exe')
            self.assertIn('RequestExecutionLevel user', script)
            self.assertIn('CRCCheck force', script)
            self.assertIn('StrCmp $Action "uninstall" wait_child', script)
            self.assertIn('--container "$EXEPATH" $Action', script)
            self.assertNotIn('ExecShell', script)
            self.assertNotIn('http', script)
            self.assertNotIn('RMDir', script)
            self.assertLess(script.index('StrCmp $Action "uninstall" skip_transport'), script.index('File /oname=layout.json'))
            self.assertLess(script.index('File /oname=layout.json'), script.index('skip_transport:'))
            self.assertLess(script.index('skip_transport:'), script.index('File /oname=OpsEmployeeAgentSetup.exe'))
            self.assertLess(script.index('File /oname=OpsEmployeeAgentSetup.exe'), script.index('CreateProcessW'))
            # A failed pre-launch extraction exits before any child can modify an install.
            payload_block=script[script.index('File /oname=layout.json'):script.index('skip_transport:')]
            self.assertIn('IfErrors failed',payload_block)
            self.assertNotIn('prepare_failed',payload_block)
            self.assertLess(script.index('CreateProcessW'), script.index('transport.ready'))
            self.assertLess(script.index('transport.ready'), script.index('WaitForSingleObject'))
        self.assertEqual(nsis_string('C:/a$b'), 'C:/a$$b')
        with self.assertRaises(ValueError): nsis_string('bad"path')

    def test_native_prepare_waits_for_ready_and_rejects_failure_or_dead_parent(self):
        import ctypes
        entry = native_entry()
        for state in ('ready', 'failed', 'stopped', 'timeout'):
            with self.subTest(state=state), tempfile.TemporaryDirectory() as temp:
                root = Path(temp); source=root/'transport'
                kernel=Mock()
                kernel.OpenProcess.return_value=123
                kernel.WaitForSingleObject.return_value=0 if state=='stopped' else 0x102
                if state in ('ready','failed'): (root/('transport.'+state)).write_bytes(b'')
                with patch.object(ctypes,'WinDLL',return_value=kernel), \
                        patch.object(entry.time,'monotonic',side_effect=[0,301]), patch.object(entry.time,'sleep'):
                    if state=='ready': entry.wait_for_transport(source)
                    else:
                        with self.assertRaises(RuntimeError): entry.wait_for_transport(source)
                kernel.CloseHandle.assert_called_once_with(123)


if __name__ == '__main__':
    unittest.main()
