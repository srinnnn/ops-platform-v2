"""Synthetic routing and temporary-directory protection; no SIT or merchant calls."""
from contextlib import redirect_stderr
import base64
import io
import os
from pathlib import Path
import tempfile
import subprocess
from threading import Event
import unittest
from unittest.mock import Mock, patch

import app
from device_identity import SIT_ORIGIN
from private_data import ensure_private_data_dir, _ACL_SCRIPT, _trusted_powershell
from review_child import launch_review_link

AF = 'e4df136a99874a164cf5910e8f8921c9'
HCO = 'ac21743329a6a4f80f7be4438c19c5ef'


def link(brand=AF):
    return 'ops-anf-employee://review?brand_id=' + brand + '&application_id=p4-anf-hco-review&task_id=synthetic-task'


class ReviewAdapterTests(unittest.TestCase):
    def test_common_review_entry_accepts_both_brands_with_original_scope_and_rejects_other_apps(self):
        from review_link import validate_native_review_link
        for brand in (AF, HCO):
            url = link(brand).replace('ops-anf-employee://review?', 'ops-p4-review://start?')
            self.assertEqual(validate_native_review_link(url),
                             validate_native_review_link(link(brand)))
            with self.assertRaises(ValueError):
                validate_native_review_link(url.replace('p4-anf-hco-review', 'p4-bape-price-verification'))
            with self.assertRaises(ValueError):
                validate_native_review_link(url + '&protocol=other')

    def test_existing_client_entry_dispatches_to_actual_review_module_without_gui_or_basic_connection(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
                'LOCALAPPDATA': directory, 'P4_ANF_LOCAL_TOOL_BEARER': 'synthetic-local-tool-only'}), \
                patch('p4.review_employee.run_review_employee') as runner, \
                patch('review_child.ensure_private_data_dir'):
            # Production's default callable is resolved explicitly here; the test
            # substitutes only the actual boundary so no browser/network can open.
            from review_child import launch_review_link as bridge
            ensure = Mock(side_effect=lambda path, **_: path)
            with patch('sys.argv', ['app.py', '--review-url', link()]), patch('review_adapter.launch_review_link',
                    side_effect=lambda url: bridge(url, ensure_data=ensure, stop=Event())):
                self.assertEqual(app.main(), 0)
            self.assertEqual(runner.call_count, 1)
            args, kwargs = runner.call_args
            self.assertEqual(args, (link(),))
            self.assertEqual(kwargs['portal_origin'], SIT_ORIGIN)
            self.assertEqual(kwargs['root'], Path(directory) / 'OpsPlatformAgent/p4-review')
            self.assertRegex(kwargs['local_token'], r'^[A-Za-z0-9_-]{43}$')
            ensure.assert_called_once_with(kwargs['root'], review_profiles=True)

    def test_both_brands_preserve_original_task_and_use_same_fixed_portal(self):
        with tempfile.TemporaryDirectory() as directory:
            for brand in (AF, HCO):
                for url in (link(brand), link(brand).replace('ops-anf-employee://review?', 'ops-p4-review://start?')):
                    with self.subTest(brand=brand, entry=url.split('?')[0]):
                        runner, ensure = Mock(), Mock(side_effect=lambda path, **_: path)
                        launch_review_link(url, environ={'LOCALAPPDATA': directory, 'P4_ANF_LOCAL_TOOL_BEARER': 'synthetic'},
                                           ensure_data=ensure, runner=runner, stop=Event())
                        self.assertEqual(runner.call_args.args, (url,))
                        self.assertEqual(runner.call_args.kwargs['portal_origin'], SIT_ORIGIN)
                        ensure.assert_called_once()

    def test_bad_link_cannot_create_directory_or_call_executor(self):
        bad = [link('bape'), link().replace('p4-anf-hco-review', 'p4-bape-price-verification'),
            link().replace('synthetic-task', '../../task'), link().replace('ops-anf-employee', 'https'),
            link().replace('ops-anf-employee', 'ops-p4-review'), link().replace('//review?', '//evil.test/review?'),
            link() + '&portal_origin=https://evil.test', link() + '&script=run.py', link() + '&task_id=second',
            link() + '#secret', link() + '#', link().replace('synthetic-task', ''), link() + '&bearer=not-allowed']
        for url in bad:
            with self.subTest(url=url):
                ensure, runner = Mock(), Mock()
                with self.assertRaises(ValueError):
                    launch_review_link(url, environ={'LOCALAPPDATA': 'D:/synthetic', 'P4_ANF_LOCAL_TOOL_BEARER': 'synthetic'}, ensure_data=ensure, runner=runner)
                ensure.assert_not_called(); runner.assert_not_called()

    def test_clean_install_uses_fresh_loopback_secret_per_launch(self):
        with tempfile.TemporaryDirectory() as root:
            runner = Mock()
            for _ in range(2):
                launch_review_link(link(), environ={'LOCALAPPDATA': root, 'P4_DEVICE_BEARER': 'synthetic-core-device'},
                                   ensure_data=lambda path, **kw: path, runner=runner, stop=Event())
            tokens = {call.kwargs['local_token'] for call in runner.call_args_list}
            self.assertEqual(len(tokens), 2)
            for token in tokens:
                self.assertRegex(token, r'^[A-Za-z0-9_-]{43}$')
            self.assertFalse(list(Path(root).iterdir()))

    def test_original_gui_default_is_unchanged_and_review_failure_does_not_print_secret(self):
        with patch('sys.argv', ['app.py']), patch('sit_window.run_sit_window') as gui:
            self.assertEqual(app.main(), 0)
            gui.assert_called_once_with()
        output = io.StringIO()
        with patch('sys.argv', ['app.py', '--review-url', link()]), \
                patch('review_adapter.launch_review_link', side_effect=RuntimeError('synthetic-private-token')), redirect_stderr(output):
            self.assertEqual(app.main(), 1)
        self.assertNotIn('synthetic-private-token', output.getvalue())

    @unittest.skipUnless(os.name == 'nt', '真实当前用户临时ACL核验需要Windows')
    def test_real_private_review_directory_is_separate_and_mode_cannot_be_silently_changed(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / 'p4-review'
            self.assertEqual(ensure_private_data_dir(data, review_profiles=True), data)
            self.assertEqual(ensure_private_data_dir(data, review_profiles=True, allow_create=False), data)
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(data, allow_create=False)
            ordinary = Path(directory) / 'basic-device'
            ensure_private_data_dir(ordinary)
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(ordinary, review_profiles=True)

    @unittest.skipUnless(os.name == 'nt', '真实只读ACL检查需要Windows')
    def test_review_acl_admits_only_fixed_brand_browser_subtrees(self):
        # Synthetic rule objects enter read-only inspection. Never grant a real
        # SID or Chrome capability any new access, even within this temporary tree.
        needle = '$childRules = @($childAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))'
        capability = 'S-1-15-3-1024-1653277547-598600573-1504598449-2187120098-1115546814-1860042162-2924348907-3700367812'
        for relative, accepted in [(AF + r'\profile\Default\Network', True), (HCO + r'\profile\Default\Cache', True),
                ('other' + r'\profile\Default\Network', False), (AF + r'\profile\outside', False)]:
            with self.subTest(relative=relative), tempfile.TemporaryDirectory() as directory:
                data = Path(directory) / 'review'; ensure_private_data_dir(data, review_profiles=True)
                (data / relative).mkdir(parents=True)
                rule = lambda mask, inheritance, propagation: ("[pscustomobject]@{IdentityReference=[pscustomobject]@{Value='" + capability + "'};"
                    "IsInherited=$false;AccessControlType='Allow';FileSystemRights=" + str(mask) + ";InheritanceFlags='" + inheritance + "';PropagationFlags='" + propagation + "'}")
                injected = needle + "\n    if ($entry -eq (Join-Path $path '" + relative + "')) { $childRules += @(" + rule(1245631, 'None', 'None') + ',' + rule(-536805376, 'ContainerInherit, ObjectInherit', 'InheritOnly') + ') }'
                script = _ACL_SCRIPT.replace(needle, injected); self.assertNotEqual(script, _ACL_SCRIPT)
                env = dict(os.environ, OPS_AGENT_PRIVATE_DIR=str(data), OPS_AGENT_ACL_MODE='VERIFY', OPS_AGENT_DATA_MODE='P4_REVIEW')
                result = subprocess.run([_trusted_powershell(), '-NoProfile', '-NonInteractive', '-EncodedCommand',
                    base64.b64encode(script.encode('utf-16le')).decode('ascii')], env=env, capture_output=True, timeout=30,
                    creationflags=subprocess.CREATE_NO_WINDOW)
                self.assertEqual(result.returncode == 0, accepted, result.stderr.decode('utf-8', errors='replace'))


if __name__ == '__main__':
    unittest.main()
