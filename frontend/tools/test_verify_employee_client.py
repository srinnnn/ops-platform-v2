import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('verify_client',Path(__file__).with_name('verify-employee-client.py'))
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)


class ClientArtifactTests(unittest.TestCase):
    def test_missing_is_explicit_and_required_build_rejects_it(self):
        with tempfile.TemporaryDirectory() as temp:
            self.assertIsNone(module.verify(temp))
            with self.assertRaises(ValueError):module.verify(temp,True)

    def test_release_slots_track_client_source_without_publishing_local_builds(self):
        source = Path(__file__).resolve().parents[2] / 'employee-agent/version.py'
        if source.is_file():
            self.assertIn('VERSION = "0.3.1"', source.read_text(encoding='utf8'))
        self.assertEqual(module.PINS['0.3.1'], {'source_commit': '30d63a454b7819c687581970c67ab23262364350', 'installer_sha256': '0674d47c691a3cbd67f5ac2ba4f5aecd7e3daf5dae6705c653f2649883cdf6c1', 'installer_bytes': 47559229})
        self.assertEqual(module.PINS['0.3.0']['installer_bytes'], 56353949)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.archive = b'historical offline fixture'
        for guard in (patch.dict(module.PINS), patch.object(module, 'PORTAL84_BYTES', len(self.archive)),
                      patch.object(module, 'PORTAL84_SHA256', hashlib.sha256(self.archive).hexdigest())):
            guard.start()
            self.addCleanup(guard.stop)

    def stage(self, version):
        folder = self.root / 'assets/employee-client' / version
        folder.mkdir(parents=True)
        body = b'synthetic-installer-' + version.encode()
        digest = hashlib.sha256(body).hexdigest()
        filename = 'OpsEmployeeAgentSetup-' + version + '-' + digest[:12] + '.exe'
        (folder / filename).write_bytes(body)
        if version == '0.3.0':
            self.previous = folder / 'OpsEmployeeAgentSetup-0.3.0-70f412096d9d.exe'
            self.previous.write_bytes(self.archive)
        pin = dict(source_commit='a'*40, installer_sha256=digest, installer_bytes=len(body))
        data = dict(version=version, platform='windows-x64', mode='NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE',
                    signed=False, installer_path='/assets/employee-client/' + version + '/' + filename, **pin)
        (folder / 'manifest.json').write_text(json.dumps(data), encoding='utf8')
        return data, pin

    def test_pending_package_blocks_archive_even_with_valid_prior_release(self):
        old, module.PINS['0.3.0'] = self.stage('0.3.0')
        self.assertIsNone(module.verify(self.root))
        self.assertIsNone(module.read_manifest(self.root))
        with self.assertRaises(ValueError):
            module.verify(self.root, True)
        with self.assertRaises(ValueError):
            module.read_manifest(self.root, True)
        self.stage('0.3.1')
        module.PINS['0.3.1'] = None
        with self.assertRaisesRegex(ValueError, 'Unpublished'):
            module.verify(self.root, True)

    def test_only_031_is_selected_and_history_is_verified(self):
        old, module.PINS['0.3.0'] = self.stage('0.3.0')
        new, module.PINS['0.3.1'] = self.stage('0.3.1')
        self.assertEqual(module.verify(self.root, True), new)
        self.assertEqual(module.read_manifest(self.root, True), new)
        self.previous.write_bytes(b'x' * len(self.archive))
        with self.assertRaisesRegex(ValueError, 'SHA256'):
            module.verify(self.root, True)
        self.previous.unlink()
        with self.assertRaises(ValueError):
            module.verify(self.root, True)
        self.previous.write_bytes(self.archive)
        (self.root / old['installer_path'].lstrip('/')).unlink()
        with self.assertRaises(ValueError):
            module.verify(self.root, True)

    def test_dist_rejects_previous_version_even_when_verified(self):
        self.root = self.root / 'dist'
        new, module.PINS['0.3.1'] = self.stage('0.3.1')
        self.assertEqual(module.verify(self.root, True), new)
        _, module.PINS['0.3.0'] = self.stage('0.3.0')
        with self.assertRaisesRegex(ValueError, 'only employee client'):
            module.verify(self.root, True)

    def test_no_silent_downgrade_if_new_manifest_missing(self):
        _, module.PINS['0.3.0'] = self.stage('0.3.0')
        module.PINS['0.3.1'] = dict(module.PINS['0.3.0'])
        with self.assertRaises(ValueError):
            module.verify(self.root, True)
        self.assertIsNone(module.verify(self.root))

    def test_exact_bytes_and_path_are_required(self):
        for version in ('0.3.1', '0.3.0'):
            data, module.PINS[version] = self.stage(version)
            target = self.root / data['installer_path'].lstrip('/')
            body = target.read_bytes()
            manifest = target.parent / 'manifest.json'
            if version == '0.3.1':
                current = data
            self.assertEqual(module.verify(self.root, True), current)
            for delta in ({'installer_path':'https://evil.invalid/setup.exe'}, {'source_commit':'b'*40},
                          {'installer_sha256':'bad'}, {'installer_bytes':True}, {'installer_bytes':60_000_000},
                          {'installer_bytes':60_000_001}, {'version':'0.2.0'}, {'mode':'SIT_BASE_CONNECTION_CANDIDATE'},
                          {'signed':True}, {'mode':'SIMULATION_ONLY'}, {'extra':True}):
                with self.subTest(version=version, change=delta), self.assertRaises(ValueError):
                    manifest.write_text(json.dumps(dict(data, **delta)), encoding='utf8')
                    module.verify(self.root, True)
            manifest.write_text(json.dumps(data), encoding='utf8')
            target.write_bytes(b'X' * len(body))
            with self.assertRaisesRegex(ValueError, 'SHA256'):
                module.verify(self.root, True)
            target.write_bytes(body)
            extra = target.parent / 'unexpected.exe'
            extra.write_bytes(b'old')
            with self.assertRaises(ValueError):
                module.verify(self.root, True)
            extra.unlink()


if __name__ == '__main__':
    unittest.main()
