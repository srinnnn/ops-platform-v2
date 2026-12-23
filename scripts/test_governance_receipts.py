"""Synthetic records for the local consistency checks only."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from core_governance import check_records, validate_catalog
from governance_receipts import ROOT, validate_receipts


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.plan = {scope: {"scope": scope, "foreign": "denied"}
                     for scope in ("project", "core", "plugin", "anf", "hco", "bape")}
        self.context = dict(commit="ab" * 20, assembly="cd" * 32, run="synthetic-1",
                            authors=["developer"], expected=self.plan, evidence_dir=self.folder)
        self.records = {}
        self.refs = {}
        for scope, cases in self.plan.items():
            self.records[scope] = dict(
                commit=self.context["commit"], assembly=self.context["assembly"], run=self.context["run"],
                scope=scope,
                authors=["developer"], executor="observer", execution_id=f"test-{scope}",
                command=f"synthetic check {scope}", exit_code=0,
                cases=[dict(case=name, status="PASS", expected=value, actual=value)
                       for name, value in cases.items()],
            )
            self.write(scope)
        self.bundle = {"receipts": list(self.refs.values())}

    def write(self, scope, raw=None):
        if raw is None:
            raw = json.dumps(self.records[scope]).encode()
        file = self.folder / f"{scope}.json"
        file.write_bytes(raw)
        self.refs.setdefault(scope, {}).update(scope=scope, path=file.name, sha256=hashlib.sha256(raw).hexdigest())

    def test_complete(self):
        self.assertIsNone(validate_receipts(self.bundle, **self.context))
        self.assertEqual(len(self.plan), 6)
        self.assertEqual(len(self.plan["anf"]), 2)

    def test_repository_entry_binds_real_head_and_each_catalog_scope(self):
        with tempfile.TemporaryDirectory() as project:
            root = Path(project).resolve()
            git = ["git", "-C", project, "-c", "user.name=Fixture",
                   "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"]
            subprocess.run(git + ["init", "-q"], check=True)
            subprocess.run(git + ["commit", "-qm", "fixture", "--allow-empty"], check=True)
            head = subprocess.check_output(git + ["rev-parse", "HEAD"], text=True).strip()
            context, index = self.folder / "context.json", self.folder / "index.json"
            plan = {k: v for k, v in self.context.items() if k != "evidence_dir"}
            plan["commit"] = head
            scopes = validate_catalog(ROOT)
            context.write_text(json.dumps(plan), encoding="utf-8")
            index.write_text(json.dumps(self.bundle), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "应验范围"):
                check_records(root, context, index, scopes)
            for scope in scopes:
                self.plan[scope] = {"observed": "synthetic-" + scope}
                self.records[scope] = dict(
                    self.records["core"], scope=scope, commit=head, execution_id="case-" + scope,
                    cases=[dict(case="observed", status="PASS", expected="synthetic-" + scope,
                                actual="synthetic-" + scope)])
                self.write(scope)
            context.write_text(json.dumps(plan), encoding="utf-8")
            index.write_text(json.dumps({"receipts": list(self.refs.values())}), encoding="utf-8")
            check_records(root, context, index, scopes)
            subprocess.run(git + ["commit", "-qm", "new version", "--allow-empty"], check=True)
            with self.assertRaisesRegex(ValueError, "本轮提交"):
                check_records(root, context, index, scopes)
            (root / "uncommitted.txt").touch()
            with self.assertRaisesRegex(ValueError, "干净候选"):
                check_records(root, context, index, scopes)

    def test_context_must_be_trusted_and_complete(self):
        for invalid in (dict(authors=[]), dict(authors=["another"]), dict(authors=["developer", "observer"]),
                        dict(commit="ab" * 4), dict(commit="cd" * 20), dict(run=" "),
                        dict(assembly="ab12"), dict(assembly="CD" * 32), dict(assembly="ef" * 32),
                        dict(run="other"), dict(expected={}), dict(expected={"core": {}}),
                        dict(expected={"core": {"case": ""}}), dict(evidence_dir=ROOT)):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_receipts(self.bundle, **(self.context | invalid))

    def test_each_scope_required_once_including_both_anf_and_hco(self):
        for omitted in self.plan:
            refs = [item for name, item in self.refs.items() if name != omitted]
            with self.subTest(omitted=omitted), self.assertRaisesRegex(ValueError, omitted):
                validate_receipts({"receipts": refs}, **self.context)
            with self.subTest(duplicate=omitted), self.assertRaisesRegex(ValueError, "重复"):
                validate_receipts({"receipts": refs + [refs[0]]}, **self.context)

    def test_reject_missing_repeated_or_changed_cases_and_expectations(self):
        first, second = self.records["core"]["cases"]
        for cases, reason in (([first], "缺少必验用例"),
                              ([first, first], "重复"),
                              ([first, second | {"case": "unregistered"}], "未登记"),
                              ([first, second | {"expected": "allow", "actual": "allow"}], "基线"),
                              ([first, second | {"actual": "allow"}], "实测结果")):
            self.records["core"]["cases"] = cases
            self.write("core")
            with self.subTest(cases=cases), self.assertRaisesRegex(ValueError, reason):
                validate_receipts(self.bundle, **self.context)

    def test_reject_stale_assembly_for_one_scope(self):
        self.records["anf"]["assembly"] = "de" * 32
        self.write("anf")
        with self.assertRaisesRegex(ValueError, "anf.*装配清单"):
            validate_receipts(self.bundle, **self.context)

    def test_reject_cross_scope_reuse(self):
        self.refs["hco"].update(self.refs["anf"], scope="hco")
        with self.assertRaisesRegex(ValueError, "范围不符"):
            validate_receipts(self.bundle, **self.context)
        self.records["hco"]["execution_id"] = "test-anf"
        self.write("hco")
        with self.assertRaisesRegex(ValueError, "复用"):
            validate_receipts(self.bundle, **self.context)

    def test_reject_self_attestation(self):
        for invalid in ({"passed": True}, {"receipts": [{"scope": "anf", "status": "PASS"}]},
                        self.bundle | {"passed": True}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_receipts(invalid, **self.context)
        self.records["core"]["authors"] = ["owner", "Other-Developer"]
        self.records["plugin"]["executor"] = "other-developer"
        self.write("core")
        self.write("plugin")
        with self.assertRaisesRegex(ValueError, "实现者"):
            validate_receipts(self.bundle, **self.context)

    def test_reject_invalid_execution_even_with_matching_digest(self):
        base = self.records["core"]
        for change in (dict(exit_code=1), dict(exit_code=False), dict(command=" "), dict(execution_id=""),
                       dict(authors=[]), dict(executor="developer"), dict(cases=[])):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.records["core"] = base | change
                self.write("core")
                validate_receipts(self.bundle, **self.context)

    def test_reject_status_only_or_skipped_results(self):
        case = self.records["core"]["cases"][0]
        for status in ("SKIP", "FAIL"):
            case["status"] = status
            self.write("core")
            with self.subTest(status=status), self.assertRaisesRegex(ValueError, "未通过"):
                validate_receipts(self.bundle, **self.context)
        for value in ("PASS", "N/A", "not run", "SKIP: unavailable", "未执行"):
            self.plan["core"]["scope"] = value
            case.update(status="PASS", actual=value, expected=value)
            self.write("core")
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "实际观测值"):
                validate_receipts(self.bundle, **self.context)

    def test_reject_bad_references_and_changed_original(self):
        for name in ("../core.json", "missing.json", str(self.folder / "core.json")):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.refs["core"]["path"] = name
                validate_receipts(self.bundle, **self.context)
        self.refs["core"]["path"] = "core.json"
        (self.folder / "core.json").write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "摘要"):
            validate_receipts(self.bundle, **self.context)

    def test_reject_bad_json_even_with_matching_digest(self):
        raw = json.dumps(self.records["core"]).encode()
        for invalid in (b"", b"[]", b'{"exit_code":1,' + raw[1:]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.write("core", invalid)
                validate_receipts(self.bundle, **self.context)

    def test_reject_shared_file_or_other_worktree(self):
        link = self.folder / "second.json"
        link.hardlink_to(self.folder / "core.json")
        with self.assertRaisesRegex(ValueError, "共用文件"):
            validate_receipts(self.bundle, **self.context)
        link.unlink()
        (self.folder / ".git").touch()
        with self.assertRaisesRegex(ValueError, "仓库外"):
            validate_receipts(self.bundle, **self.context)
