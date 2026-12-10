"""Keep demo-only imports off the real default device-window entry."""
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from unittest.mock import Mock

import app


class AppStartupTests(unittest.TestCase):
    review_url='ops-p4-review://start?brand_id=842552234f8c9496f6c55ba2359ae221&application_id=p4-rapido-review&task_id=synthetic'

    def test_registered_review_flag_and_direct_uri_use_original_start_path(self):
        for args in (['--review-url',self.review_url],[self.review_url]):
            with self.subTest(args=args),patch.object(sys,'argv',['agent.exe',*args]),patch('p4_components.start_review') as start:
                self.assertEqual(app.main(),0)
                start.assert_called_once_with(self.review_url)

    def test_registered_review_flag_rejects_missing_extra_and_wrong_scheme(self):
        for args in (['--review-url'],['--review-url',self.review_url,'extra']):
            with self.subTest(args=args),patch.object(sys,'argv',['agent.exe',*args]),patch('p4_components.start_review') as start:
                with self.assertRaises(SystemExit) as failure:app.main()
                self.assertEqual(failure.exception.code,2);start.assert_not_called()
        for value in ('https://synthetic.invalid','chrome-extension://synthetic/collector.html'):
            with patch.object(sys,'argv',['agent.exe','--review-url',value]),patch('p4_components.start_review',side_effect=ValueError('UNSUPPORTED')):
                self.assertEqual(app.main(),1)

    def test_registered_review_flag_keeps_original_scope_failure_sanitized(self):
        with patch.object(sys,'argv',['agent.exe','--review-url',self.review_url]),patch(
                'p4_components.start_review',side_effect=ValueError('UNSUPPORTED_P4_REVIEW_SCOPE')):
            self.assertEqual(app.main(),1)

    def test_default_entry_delegates_without_demo_or_selftest_imports(self):
        program = """
import importlib.abc
import sys
from types import SimpleNamespace
class NoDemoImports(importlib.abc.MetaPathFinder):
    def find_spec(self,fullname,path=None,target=None):
        if fullname.split('.')[0] in {'agent_state','mock_transport','diagnostics','execution_contract','playwright','jsonschema','tkinter'}:
            raise AssertionError('Demo-only import delayed the device window: '+fullname)
sys.meta_path.insert(0,NoDemoImports())
from browser_control import _reject_reparse
import private_data
import app
calls=[]
sys.modules['sit_window']=SimpleNamespace(run_sit_window=lambda:calls.append('original_device_window'))
sys.argv=['agent.exe']
assert app.main()==0
assert calls==['original_device_window']
"""
        subprocess.run([sys.executable,'-B','-c',program],cwd=Path(__file__).parent,check=True,
                       capture_output=True,text=True)

    def test_default_entry_keeps_original_error_message(self):
        error=Mock()
        window=Mock(side_effect=RuntimeError('ORIGINAL_SAFETY_CHECK_FAILED'))
        with patch.dict(sys.modules,{'sit_window':SimpleNamespace(run_sit_window=window),
                                    'tkinter':SimpleNamespace(messagebox=SimpleNamespace(showerror=error))}),patch.object(sys,'argv',['agent.exe']):
            self.assertEqual(app.main(),1)
        window.assert_called_once_with()
        error.assert_called_once_with('无法启动','无法确认运行环境或本地数据保护，请联系管理员检查。')

    def test_local_test_window_keeps_static_check_before_data_or_ui(self):
        with patch('diagnostics.check_static',side_effect=RuntimeError('STATIC_CHECK_REQUIRED')):
            with self.assertRaisesRegex(RuntimeError,'STATIC_CHECK_REQUIRED'):
                app.run_window()

    def test_self_test_keeps_original_diagnostics(self):
        with patch('diagnostics.run_self_check',side_effect=RuntimeError('ORIGINAL_DIAGNOSTICS_REQUIRED')):
            with self.assertRaisesRegex(RuntimeError,'ORIGINAL_DIAGNOSTICS_REQUIRED'):
                app.self_test()


if __name__=='__main__':
    unittest.main()
