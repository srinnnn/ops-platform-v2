from contextlib import ExitStack, redirect_stderr, redirect_stdout
from copy import deepcopy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import check_delivery_source as checker


class FixedCandidateSelectionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name).resolve()
        self.p4 = root / 'p4-three-brand-candidate.json'
        self.dictionary = root / 'tencent-platform-dictionary-candidate.json'
        self.first, self.second = checker.PROJECT_PATHS
        self.first_path = root / checker.PROJECT_PATHS[self.first].name
        self.second_path = root / checker.PROJECT_PATHS[self.second].name
        self.current = {'backend/app.go': ('100644', '1' * 40),
                        'frontend/app.ts': ('100644', '2' * 40),
                        'functions/app.py': ('100644', '3' * 40)}
        self.previous = {**self.current, 'backend/app.go': ('100644', '0' * 40)}
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(checker, 'CANDIDATE_PATH', self.p4))
        self.stack.enter_context(patch.object(checker, 'DICTIONARY_CANDIDATE_PATH', self.dictionary))
        self.stack.enter_context(patch.dict(checker.PROJECT_PATHS, {
            self.first: self.first_path, self.second: self.second_path}, clear=True))
        self.stack.enter_context(patch.object(checker, 'tree', side_effect=self.tree))
        self.stack.enter_context(patch.object(checker, 'git_object', side_effect=self.object))
        self.record = checker.candidate_record('HEAD')
        self.old_record = checker.candidate_record('b' * 40)
        self.dictionary_record = checker.candidate_record('HEAD', checker.DICTIONARY_CANDIDATE_KIND)

    def test_each_project_uses_its_own_pinned_candidate(self):
        previous = checker.candidate_record('b' * 40, self.first)
        self.save(self.first_path, previous)
        selected = checker.candidate_record('a' * 40, self.second)
        self.save(self.second_path, selected)
        self.assertEqual(checker.select_candidate(self.current)[0], selected)
        self.assertEqual(json.loads(self.first_path.read_text()), previous)
        self.assertEqual(selected['release_state'], 'PENDING')
        self.validate(selected)

    def tree(self, ref):
        return dict(self.previous if ref == 'b' * 40 else self.current)

    def object(self, ref):
        commit = 'b' * 40 if ref.startswith('b' * 40) else 'a' * 40
        if ref.endswith('^{commit}'):
            return commit
        if ref.endswith('^{tree}'):
            return ('c' if commit == 'a' * 40 else 'd') * 40
        return {'backend': '4', 'frontend': '5', 'functions': '6'}[ref.split(':')[-1]] * 40

    def save(self, path, record):
        path.write_text(json.dumps(record), encoding='utf-8')

    def validate(self, record):
        return checker.validate_candidate(record, self.current, self.current,
            self.object(record['source_commit'] + '^{tree}'),
            {name: value['source_tree_id'] for name, value in self.record['components'].items()})

    def test_both_task_kinds_keep_the_same_full_component_validator(self):
        for record in (self.record, self.dictionary_record):
            self.assertEqual(self.validate(record), 3)
            self.assertEqual(set(record['components']), {'core', 'portal', 'functions'})
            self.assertTrue(all(c['BEE']['state'] == 'PENDING' for c in record['components'].values()))
        self.assertEqual(self.record['kind'], 'P4_THREE_BRAND_CANDIDATE')

    def test_default_candidate_selects_dictionary_when_p4_source_is_stale(self):
        self.save(self.p4, self.old_record)
        self.save(self.dictionary, self.dictionary_record)
        record, source = checker.select_candidate(self.current)
        self.assertEqual(record['kind'], checker.DICTIONARY_CANDIDATE_KIND)
        self.assertEqual(source, self.current)
        self.assertEqual(json.loads(self.p4.read_text()), self.old_record)

    def test_approved_functions_branch_keeps_default_targets_and_both_candidate_kinds(self):
        for original in (self.record, self.dictionary_record):
            with self.subTest(kind=original['kind']):
                self.assertEqual({name: component['target_branch'] for name, component in original['components'].items()},
                    {'core': 'main', 'portal': 'build/portal-bee-static-build', 'functions': 'master'})
                record = deepcopy(original)
                record['components']['functions']['target_branch'] = checker.APPROVED_FUNCTIONS_BRANCH
                self.assertEqual(self.validate(record), 3)

    def test_functions_branch_allowance_is_exact_and_does_not_apply_to_other_components(self):
        for original in (self.record, self.dictionary_record):
            exact = checker.APPROVED_FUNCTIONS_BRANCH
            for branch in ('arbitrary', exact + '-extra', exact[:-1], 'refs/heads/' + exact,
                           exact.split('/')[0] + '/' + exact.split('/', 1)[1].upper(), exact + '\n', None):
                record = deepcopy(original)
                record['components']['functions']['target_branch'] = branch
                with self.subTest(kind=original['kind'], branch=branch), self.assertRaisesRegex(ValueError, 'target mismatch: functions'):
                    self.validate(record)
            for name in ('core', 'portal'):
                record = deepcopy(original)
                record['components'][name]['target_branch'] = checker.APPROVED_FUNCTIONS_BRANCH
                with self.subTest(kind=original['kind'], component=name), self.assertRaisesRegex(ValueError, 'target mismatch: ' + name):
                    self.validate(record)

    def test_approved_functions_branch_does_not_bypass_source_or_mapping_tampering(self):
        approved = deepcopy(self.dictionary_record)
        approved['components']['functions']['target_branch'] = checker.APPROVED_FUNCTIONS_BRANCH
        for field, value in (('source_prefix', 'backend'), ('target_repository', 'other-repo'), ('source_tree_id', '0' * 40)):
            record = deepcopy(approved)
            record['components']['functions'][field] = value
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'target mismatch: functions'):
                self.validate(record)
        for mutation in ('delete', 'blob', 'mode'):
            record = deepcopy(approved)
            item = next(item for item in record['file_mapping'] if item['component'] == 'functions')
            if mutation == 'delete':
                record['file_mapping'].remove(item)
            else:
                item['git_object_id' if mutation == 'blob' else 'mode'] = '9' * 40 if mutation == 'blob' else '100755'
            with self.subTest(mutation=mutation), self.assertRaisesRegex(ValueError, 'cover every'):
                self.validate(record)

    def test_approved_functions_branch_cannot_claim_builds_or_skip_release_evidence(self):
        record = deepcopy(self.dictionary_record)
        record['components']['functions']['target_branch'] = checker.APPROVED_FUNCTIONS_BRANCH
        args = (record, self.current, self.current, self.object(record['source_commit'] + '^{tree}'),
                {name: value['source_tree_id'] for name, value in record['components'].items()})
        with self.assertRaisesRegex(ValueError, 'RELEASE_PENDING'):
            checker.validate_candidate(*args, release=True)
        record['components']['functions']['image_digest_ref'] = 'registry.invalid/functions@sha256:' + 'f' * 64
        with self.assertRaisesRegex(ValueError, 'cannot claim'):
            self.validate(record)
        record['components']['functions']['image_digest_ref'] = None
        with patch.object(checker, 'validate_company_git_trees', side_effect=ValueError('missing preservation evidence')) as company:
            with self.assertRaisesRegex(ValueError, 'missing preservation evidence'):
                checker.validate_candidate(*args, release=True, company_repositories={'functions': 'synthetic-not-opened'})
            company.assert_called_once()
        with patch.object(checker, 'validate_company_git_trees'), patch.object(
                checker, 'validate_release_builds', side_effect=ValueError('missing fixed build receipt')) as builds:
            with self.assertRaisesRegex(ValueError, 'missing fixed build receipt'):
                checker.validate_candidate(*args, release=True, company_repositories={'functions': 'synthetic-not-opened'})
            builds.assert_called_once_with(record)

    def test_old_p4_is_selected_when_it_is_the_only_match(self):
        self.save(self.p4, self.record)
        record, _ = checker.select_candidate(self.current)
        self.assertEqual(record['kind'], checker.P4_CANDIDATE_KIND)

    def test_no_match_missing_candidate_and_every_component_mode_or_blob_drift_reject(self):
        with self.assertRaisesRegex(ValueError, 'no fixed task candidate'):
            checker.select_candidate(self.current)
        self.save(self.p4, self.record)
        for path in self.current:
            for pair in [('100644', '9' * 40), ('100755', self.current[path][1])]:
                with self.subTest(path=path, pair=pair), self.assertRaisesRegex(ValueError, 'no fixed task candidate'):
                    checker.select_candidate({**self.current, path: pair})
        with self.assertRaisesRegex(ValueError, 'missing'):
            checker.select_candidate(self.current, checker.DICTIONARY_CANDIDATE_KIND)

    def test_ambiguity_rejects_instead_of_selecting_newer_or_p4_first(self):
        self.save(self.p4, self.record)
        self.save(self.dictionary, self.dictionary_record)
        with self.assertRaisesRegex(ValueError, 'Multiple fixed task candidates'):
            checker.select_candidate(self.current)
        chosen, _ = checker.select_candidate(self.current, checker.DICTIONARY_CANDIDATE_KIND)
        self.assertEqual(chosen['kind'], checker.DICTIONARY_CANDIDATE_KIND)

    def test_wrong_path_kind_and_unknown_identity_reject(self):
        self.save(self.p4, self.dictionary_record)
        with self.assertRaisesRegex(ValueError, 'path/kind mismatch'):
            checker.select_candidate(self.current)
        invalid = deepcopy(self.record)
        invalid['kind'] = 'ARBITRARY_TASK'
        with self.assertRaisesRegex(ValueError, 'PENDING_SOURCE'):
            self.validate(invalid)
        for kind in ['ARBITRARY_TASK', '../elsewhere.json']:
            with self.assertRaisesRegex(ValueError, 'Unsupported fixed candidate kind'):
                checker.candidate_record('HEAD', kind)

    def prepare(self, **kwargs):
        with patch.object(checker, 'validate_foundation_history', return_value=772), patch.object(
                checker.subprocess, 'check_output', return_value=''), redirect_stdout(io.StringIO()):
            checker.candidate_main(prepare=True, **kwargs)

    def test_single_project_preparation_preserves_both_historical_records(self):
        self.save(self.p4, self.old_record)
        self.save(self.dictionary, self.dictionary_record)
        originals = [path.read_bytes() for path in (self.p4, self.dictionary)]
        self.prepare(candidate_kind=self.first)
        self.assertEqual(originals, [path.read_bytes() for path in (self.p4, self.dictionary)])
        self.assertEqual(json.loads(self.first_path.read_text())['kind'], self.first)

    def test_dictionary_prepare_does_not_write_p4_and_defaults_still_prepare_p4(self):
        self.save(self.p4, self.old_record)
        original = self.p4.read_bytes()
        self.prepare(candidate_kind=checker.DICTIONARY_CANDIDATE_KIND)
        self.assertEqual(self.p4.read_bytes(), original)
        self.assertEqual(json.loads(self.dictionary.read_text())['kind'], checker.DICTIONARY_CANDIDATE_KIND)
        dictionary_bytes = self.dictionary.read_bytes()
        self.prepare()
        self.assertEqual(json.loads(self.p4.read_text())['kind'], checker.P4_CANDIDATE_KIND)
        self.assertEqual(self.dictionary.read_bytes(), dictionary_bytes)

    def test_dictionary_prepare_refuses_to_replace_unrelated_document(self):
        self.dictionary.write_text('{"kind":"unrelated"}', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'unrelated'):
            self.prepare(candidate_kind=checker.DICTIONARY_CANDIDATE_KIND)
        self.assertEqual(json.loads(self.dictionary.read_text()), {'kind': 'unrelated'})

    def test_dictionary_source_only_still_cannot_certify_release(self):
        record = self.dictionary_record
        with self.assertRaisesRegex(ValueError, 'RELEASE_PENDING'):
            checker.validate_candidate(record, self.current, self.current,
                self.object(record['source_commit'] + '^{tree}'),
                {name: value['source_tree_id'] for name, value in record['components'].items()}, release=True)

    def test_fixed_manifest_cannot_redirect_to_an_arbitrary_link_target(self):
        self.save(self.dictionary, self.dictionary_record)
        with patch.object(Path, 'resolve', return_value=self.dictionary.parent / 'elsewhere.json'):
            with self.assertRaisesRegex(ValueError, 'must not be linked'):
                checker.select_candidate(self.current, checker.DICTIONARY_CANDIDATE_KIND)

    def test_release_defaults_to_p4_and_other_kind_must_be_explicit(self):
        for requested, expected in [(None, checker.P4_CANDIDATE_KIND),
                                    (checker.DICTIONARY_CANDIDATE_KIND, checker.DICTIONARY_CANDIDATE_KIND)]:
            with self.subTest(requested=requested), patch.object(checker, 'validate_foundation_history', return_value=772), patch.object(
                    checker.subprocess, 'check_output', return_value=''), patch.object(
                    checker, 'select_candidate', side_effect=ValueError('selection reached')) as select:
                with self.assertRaisesRegex(ValueError, 'selection reached'):
                    checker.candidate_main(release=True, candidate_kind=requested,
                        company_repositories={name: 'synthetic-not-opened' for name in checker.COMPONENT_TARGETS})
                select.assert_called_once_with(self.current, expected)

    def test_cli_does_not_accept_custom_paths_unknown_kinds_or_kind_without_mode(self):
        for arguments in [
            ['--candidate', '--candidate-path', str(self.dictionary)],
            ['--candidate', '--candidate-kind', 'ARBITRARY_TASK'],
            ['--candidate-kind', checker.DICTIONARY_CANDIDATE_KIND],
        ]:
            with self.subTest(arguments=arguments), patch('sys.argv', ['check_delivery_source.py'] + arguments), redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    checker.main()
                self.assertEqual(raised.exception.code, 2)


if __name__ == '__main__':
    unittest.main()
