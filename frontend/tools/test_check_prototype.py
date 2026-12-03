import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


class PrototypeCheckTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.repo = root / 'portal checkout'
        self.source = root / 'original frontend'
        self.script = self.repo / 'tools/check-prototype.py'
        self.manifest = self.repo / 'docs/prototype-baseline.json'
        self.script.parent.mkdir(parents=True)
        self.manifest.parent.mkdir(parents=True)
        original = Path(__file__).resolve().parent
        shutil.copyfile(original / 'check-prototype.py', self.script)
        baseline = json.loads((original.parent / 'docs/prototype-baseline.json').read_text(encoding='utf-8'))
        self.files = []
        for item in baseline['files']:
            path = item['path']
            content = f'{path}\r\n'.encode()
            self.files.append({'path': path, 'sha256': hashlib.sha256(content).hexdigest()})
            for directory, data in [(self.source, content), (self.repo / 'frontend', content.replace(b'\r\n', b'\n'))]:
                target = {'src/App.jsx': 'src/App.tsx', 'vite.config.js': 'vite.config.ts',
                   'src/layout/InternalShell.jsx': 'src/layout/DigitalWorkspaceShell.tsx',
                   'src/layout/InternalShell.test.jsx': 'src/AppNavigation.test.jsx'}.get(path, path)
                file = directory / (path if directory == self.source else target)
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
        self.write_manifest()

    def write_manifest(self):
        self.manifest.write_text(json.dumps({'files': self.files}), encoding='utf-8')

    def check(self, *args, env_source=None):
        env = os.environ.copy()
        env.pop('PORTAL_PROTOTYPE_SOURCE', None)
        if env_source is not None:
            env['PORTAL_PROTOTYPE_SOURCE'] = str(env_source)
        result = subprocess.run([sys.executable, '-B', '-X', 'utf8', self.script, *args],
                                cwd=self.source.parent, env=env, capture_output=True, encoding='utf-8', timeout=20)
        return result.returncode, json.loads(result.stdout)

    def test_cli_wins_over_environment_and_supports_relative_paths_with_spaces(self):
        code, report = self.check('--source', self.source.name, env_source='missing')
        self.assertEqual((code, report['status'], report['source_files'], report['motion_files_unchanged']), (0, 'PASS', 104, 12))

    def test_environment_source(self):
        code, report = self.check(env_source=self.source)
        self.assertEqual((code, report['status']), (0, 'PASS'))

    def test_missing_configuration_and_directory_fail(self):
        for args, error in [((), 'PROTOTYPE_SOURCE_REQUIRED'), (('--source', 'missing'), 'PROTOTYPE_SOURCE_NOT_DIRECTORY')]:
            with self.subTest(error=error):
                code, report = self.check(*args)
                self.assertEqual((code, report['status'], report['source_files']), (1, 'FAIL', 0))
                self.assertTrue(report['errors'][0].startswith(error))

    def test_missing_source_file_fails_with_actual_verified_counts(self):
        motion = 'src/auth/GradientWaves.jsx'
        (self.source / motion).unlink()
        code, report = self.check(env_source=self.source)
        self.assertEqual((code, report['source_files'], report['motion_files_unchanged']), (1, 103, 11))
        self.assertTrue(report['errors'][0].startswith(f'SOURCE_UNREADABLE:{motion}'))

    def test_changed_motion_fails_even_when_all_source_hashes_match(self):
        motion = 'src/auth/GradientWaves.jsx'
        (self.repo / 'frontend' / motion).write_text('changed', encoding='utf-8')
        code, report = self.check(env_source=self.source)
        self.assertEqual((code, report['source_files'], report['motion_files_unchanged']), (1, 104, 11))
        self.assertIn(f'MOTION_CHANGED:{motion}', report['errors'])

    def test_incomplete_baseline_cannot_pass(self):
        self.files.pop()
        self.write_manifest()
        code, report = self.check(env_source=self.source)
        self.assertEqual((code, report['status']), (1, 'FAIL'))
        self.assertTrue(report['errors'][0].startswith('PROTOTYPE_BASELINE_INVALID'))

    def test_missing_target_fails(self):
        target = 'src/App.test.jsx'
        self.assertTrue((self.repo / 'frontend' / target).is_file())
        (self.repo / 'frontend' / target).unlink()
        code, report = self.check(env_source=self.source)
        self.assertEqual((code, report['status']), (1, 'FAIL'))
        self.assertIn(f'TARGET_MISSING:{target}', report['errors'])
        self.assertNotIn(target, report['adapted'])
