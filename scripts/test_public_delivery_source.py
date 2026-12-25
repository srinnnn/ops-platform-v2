"""Public source receipts must never substitute for a company build."""
from contextlib import redirect_stdout
from copy import deepcopy
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import check_delivery_source as checker


class PublicSourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = root = Path(temp.name).resolve()

        def git(*args):
            return subprocess.check_output([
                'git', '-C', str(root), '-c', 'user.name=Source tests', '-c', 'user.email=test@example.invalid',
                '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args], text=True).strip()

        git('init', '-q')
        for folder in ('backend', 'frontend', 'functions', 'sdk'):
            (root / folder).mkdir()
            (root / folder / 'app').write_bytes(folder.encode())
        git('add', '.')
        source_tree = git('write-tree')
        cls.source = git('commit-tree', source_tree, '-m', 'fixed source')
        cls.other = git('commit-tree', source_tree, '-m', 'unrelated same-tree commit')
        git('update-ref', 'HEAD', cls.source)
        with patch.object(checker, 'ROOT', root), patch.object(checker, 'PUBLIC_HISTORY', cls.source):
            cls.record = checker.public_candidate_record(cls.source)
        cls.manifest = root / checker.PUBLIC_PATH
        cls.manifest.parent.mkdir()
        cls.raw = (json.dumps(cls.record, indent=2) + '\n').encode()
        cls.manifest.write_bytes(cls.raw)
        git('add', checker.PUBLIC_PATH)
        git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-p', cls.source, '-m', 'source record'))
        with patch.object(checker, 'ROOT', root):
            cls.current = checker.tree('HEAD')

    def setUp(self):
        for key, value in (('ROOT', self.root), ('PUBLIC_HISTORY', self.source)):
            replacement = patch.object(checker, key, value)
            replacement.start()
            self.addCleanup(replacement.stop)

    def test_published_public_record_cannot_prepare_or_certify_a_project(self):
        with patch.object(checker, "validate_foundation_history", return_value=7), \
                patch.object(checker, "candidate_record", side_effect=AssertionError("unexpected write")), \
                patch.object(checker, "select_candidate", side_effect=AssertionError("project fallback")):
            original = self.manifest.read_bytes()
            self.manifest.unlink()
            try:
                for args in ({"prepare": True}, {"candidate_kind": checker.P4_CANDIDATE_KIND},
                             {"release": True, "company_repositories": {k: "not-opened" for k in checker.COMPONENT_TARGETS}}):
                    with self.subTest(args=args), self.assertRaisesRegex(ValueError, "separate project"):
                        checker.candidate_main(**args)
            finally:
                self.manifest.write_bytes(original)

    def test_default_cli_checks_public_record_and_both_historical_checks_without_release(self):
        output = io.StringIO()
        with patch('sys.argv', ['check_delivery_source.py', '--candidate']), redirect_stdout(output), \
                patch.object(checker, 'validate_foundation_history', return_value=7) as foundation, \
                patch.object(checker, 'check_public_history', return_value=8) as history, \
                patch.object(checker, 'select_candidate', side_effect=AssertionError('legacy fallback')):
            checker.main()
        foundation.assert_called_once_with()
        history.assert_called_once_with()
        self.assertIn('PUBLIC CANDIDATE SOURCE VERIFIED: 4 files', output.getvalue())
        self.assertIn('company builds PENDING; NOT RELEASE VERIFIED', output.getvalue())

    def test_missing_or_uncommitted_manifest_and_unrelated_source_rejected(self):
        without = {p: v for p, v in self.current.items() if p != checker.PUBLIC_PATH}
        with self.assertRaisesRegex(ValueError, 'committed'):
            checker.validate_public_candidate(without)
        self.addCleanup(self.manifest.write_bytes, self.raw)
        self.manifest.write_bytes(self.raw + b' ')
        with self.assertRaisesRegex(ValueError, 'committed'):
            checker.validate_public_candidate(self.current)
        with self.assertRaisesRegex(ValueError, 'ancestry'):
            checker.public_candidate_record(self.other)
        for ref in ('HEAD', self.source[:8], None, self.record['source_tree_id']):
            with self.subTest(ref=ref), self.assertRaises(ValueError):
                checker.public_candidate_record(ref)

    def test_prohibit_release_claims_duplicate_keys_and_mismatched_digests(self):
        self.addCleanup(self.manifest.write_bytes, self.raw)
        changes = [self.raw.replace(b'"file_count": 4', b'"file_count": 3, "file_count": 4')]
        for mutate in (lambda v: v.update(release_state='BUILT'),
                       lambda v: v.update(source_tree_id='0' * 40),
                       lambda v: v.update(history_commit='0' * 40),
                       lambda v: v['components']['core'].update(BEE={'state': 'SUCCESS'}),
                       lambda v: v['components']['portal'].update(source_tree_id='0' * 40),
                       lambda v: v['components']['functions'].update(files_sha256='0' * 64),
                       lambda v: v['sdk'].update(file_count=True)):
            record = deepcopy(self.record)
            mutate(record)
            changes.append((json.dumps(record, indent=2) + '\n').encode())
        for raw in changes:
            self.manifest.write_bytes(raw)
            with patch.object(checker, 'source_git', return_value=raw), \
                    patch.object(checker, 'public_candidate_record', return_value=self.record), \
                    self.assertRaisesRegex(ValueError, 'release PENDING'):
                checker.validate_public_candidate(self.current)

    def test_every_source_group_rejects_path_mode_and_content_changes(self):
        with patch.object(checker, 'source_git', return_value=self.raw), \
                patch.object(checker, 'public_candidate_record', return_value=self.record), \
                patch.object(checker, 'tree', return_value=self.current):
            for path, (mode, oid) in checker.public_entries(self.current).items():
                for changed, value in ((path, ('100755', oid)), (path, (mode, '0' * 40)),
                                       (path + '.extra', (mode, oid)), (path, None)):
                    files = dict(self.current)
                    if value is None:
                        del files[changed]
                    else:
                        files[changed] = value
                    with self.subTest(path=changed, value=value), self.assertRaisesRegex(ValueError, 'paths, modes'):
                        checker.validate_public_candidate(files)

    def test_missing_original_or_unavailable_blob_blocks(self):
        with patch.object(checker, 'candidate_path', return_value=self.root / 'governance' / 'missing.json'), \
                self.assertRaisesRegex(ValueError, 'Source Git object'):
            checker.check_public_history()
        with self.assertRaisesRegex(ValueError, 'blob is missing'):
            checker.check_source_blobs({'0' * 40})


class FixedHistoryTests(unittest.TestCase):
    def test_readback_rejects_truncated_or_corrupted_bytes_with_an_intact_header(self):
        oid = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
        header = oid.encode() + b' blob '
        checker.verify_source_blob(io.BytesIO(header + b'0\n\n'), oid)
        for payload in (b'0\n', b'4\nab', b'1\nx\n', b'X\n\n'):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                checker.verify_source_blob(io.BytesIO(header + payload), oid)

    def test_historical_objects_never_substitute_for_current_release_files(self):
        files = checker.archived_delivery_files()
        self.assertEqual(len(files), 33)
        frozen = checker._read_archived(files)
        checker.verify_archived_receipts(frozen)
        for path, raw in frozen.items():
            with self.subTest(path=path):
                if path.startswith("governance/evidence/"):
                    with self.assertRaisesRegex(ValueError, "missing"):
                        checker.fixed_evidence(path, checker.hashlib.sha256(raw).hexdigest())
                if path.startswith("governance/evidence/joint-"):
                    with self.assertRaises((ValueError, json.JSONDecodeError)):
                        checker.verify_archived_receipts({**frozen, path: raw + b"!"})

    def test_renamed_and_reformatted_historical_receipts_are_rejected(self):
        frozen = checker._read_archived(checker.archived_delivery_files())
        with tempfile.TemporaryDirectory() as tmp, patch.object(checker, "ROOT", Path(tmp).resolve()):
            rel = "governance/evidence/current.json"
            target = checker.ROOT / rel
            target.parent.mkdir(parents=True)
            for name, raw in frozen.items():
                if not name.startswith("governance/evidence/joint-"):
                    continue
                with self.subTest(path=name):
                    for data in (raw, json.dumps(json.loads(raw), sort_keys=True).encode() + b" "):
                        target.write_bytes(data)
                        with self.assertRaisesRegex(ValueError, "Historical receipt"):
                            checker.fixed_evidence(rel, checker.hashlib.sha256(data).hexdigest())

    def test_each_previous_build_identity_is_blocked_even_without_the_old_receipt_name(self):
        frozen = checker._read_archived(checker.archived_delivery_files())
        for path, raw in frozen.items():
            if "joint-three-component-built-source" not in path:
                continue
            record = json.loads(raw)
            with self.assertRaisesRegex(ValueError, "Historical delivery"):
                checker.validate_release_builds(record)
            for name, prior in record["components"].items():
                fresh = {"target_branch": prior["target_branch"], "delivery_sha": "9" * 40,
                         "BEE": {"id": 99999999, "number": 99999999},
                         "image_digest_ref": "registry.invalid/new@sha256:" + "1" * 64}
                checker._require_current_build(name, fresh)
                for field in ("delivery_sha", "image_digest_ref", "preservation_receipt_sha256"):
                    value = prior[field]
                    if field == "image_digest_ref":
                        value = "registry.invalid/renamed@" + value.rsplit("@", 1)[-1]
                    with self.subTest(name=name, field=field), self.assertRaisesRegex(ValueError, "Historical"):
                        checker._require_current_build(name, {**fresh, field: value})
                for field in ("id", "number", "receipt_sha256"):
                    changed = {**fresh, "BEE": {**fresh["BEE"], field: prior["BEE"][field]}}
                    with self.subTest(name=name, field=field), self.assertRaisesRegex(ValueError, "Historical"):
                        checker._require_current_build(name, changed)

    def test_original_files_including_migrations_are_accessible(self):
        self.assertEqual(checker.check_public_history(), 2471)
