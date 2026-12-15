import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from review_configuration import installed_review_environment


class InstalledReviewConfigurationTests(unittest.TestCase):
    def test_probe_reports_exact_missing_items_and_never_opens_signing_key(self):
        from review_configuration import review_configuration_issues, AF_BRANDS
        from review_link import BRANDS
        self.assertEqual(set(AF_BRANDS.values()), BRANDS)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            key = root / 'synthetic.key'
            self.assertEqual(review_configuration_issues(root, {}), dict.fromkeys(BRANDS, 'credentials'))
            key.write_bytes(b'x' * 43)
            env = {'ANF_P4_STOP_SIGNERS_JSON': json.dumps({'anf': {
                'brand_id': AF_BRANDS['anf'], 'key_id': 'test', 'key_file': str(key)}})}
            with patch.object(Path, 'open', side_effect=AssertionError('no secret reads')):
                self.assertEqual(review_configuration_issues(root, env),
                                 {AF_BRANDS['anf']: 'credential', AF_BRANDS['hco']: 'credentials'})
                env['P4_ANF_LOCAL_TOOL_BEARER'] = 'synthetic'
                self.assertEqual(review_configuration_issues(root, env), {AF_BRANDS['hco']: 'signer'})
                env['ANF_P4_STOP_SIGNERS_JSON'] = 'invalid'
                self.assertEqual(review_configuration_issues(root, env), dict.fromkeys(BRANDS, 'signer'))

    def test_missing_files_do_not_create_a_secret_or_adopt_core_device_credential(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            original = {'P4_DEVICE_BEARER': 'synthetic-core-only'}
            self.assertEqual(installed_review_environment(root, original), original)
            self.assertEqual(list(root.iterdir()), [])

    def test_private_files_supply_only_local_token_and_signer_references(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'local-tool.key').write_bytes(b'a' * 43)
            declarations = {'anf': {'brand_id': 'synthetic-brand', 'key_id': 'synthetic-id', 'key_file': 'synthetic-not-opened.key'}}
            text = json.dumps(declarations)
            (root / 'stop-signers.json').write_text(text, encoding='utf-8')
            original = {'LOCALAPPDATA': folder}
            result = installed_review_environment(root, original)
            self.assertEqual(result['P4_ANF_LOCAL_TOOL_BEARER'], 'a' * 43)
            self.assertEqual(result['ANF_P4_STOP_SIGNERS_JSON'], text)
            self.assertEqual(original, {'LOCALAPPDATA': folder})
            self.assertEqual(len(list(root.iterdir())), 2)

    def test_existing_controlled_environment_has_precedence_without_reading_files(self):
        with tempfile.TemporaryDirectory() as folder:
            original = {'P4_ANF_LOCAL_TOOL_BEARER': 'existing-local', 'ANF_P4_STOP_SIGNERS_JSON': 'existing-signers'}
            with patch.object(Path, 'open', side_effect=AssertionError('must not read settings')):
                self.assertEqual(installed_review_environment(Path(folder), original), original)

    def test_invalid_or_oversized_files_fail_with_fixed_error_without_disclosing_content(self):
        for name, raw in [('local-tool.key', b'private-bad-token'), ('local-tool.key', b'a' * 44),
                          ('stop-signers.json', b'x' * 16385), ('stop-signers.json', b'{"bape":{}}'),
                          ('stop-signers.json', b'[]'), ('stop-signers.json', b'{}'), ('stop-signers.json', b'\xff')]:
            with self.subTest(name=name, length=len(raw)), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                (root / name).write_bytes(raw)
                with self.assertRaisesRegex(ValueError, '^P4_LOCAL_TOOL_CONFIGURATION_REQUIRED$'):
                    installed_review_environment(root, {})

    def test_hardlinked_settings_are_rejected(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            original = root / 'other.key'
            original.write_bytes(b'a' * 43)
            os.link(original, root / 'local-tool.key')
            with self.assertRaisesRegex(ValueError, '^P4_LOCAL_TOOL_CONFIGURATION_REQUIRED$'):
                installed_review_environment(root, {})


if __name__ == '__main__':
    unittest.main()
