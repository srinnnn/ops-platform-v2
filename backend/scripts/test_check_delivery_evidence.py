import copy
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

import check_delivery_evidence as validator

class EvidenceChecks(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.sha = "a" * 40
        report = dict(source_commit=self.sha, commands=[dict(command=["synthetic-command"], exit_code=0)])
        report.update({x: "PASS" for x in validator.CHECKS})
        raw = json.dumps(report).encode()
        (self.root / "report.json").write_bytes(raw)
        (self.root / "raw.log").write_bytes(b"synthetic evidence only\n")
        row = dict(source_commit=self.sha, report="report.json", report_sha256=hashlib.sha256(raw).hexdigest(), merge_status="MERGED", review_status="PASS", evidence=[dict(path="raw.log", sha256=hashlib.sha256((self.root / "raw.log").read_bytes()).hexdigest())])
        self.manifest = dict(task_id="OPS_CORE_COMPLETE_DELIVERY_V1", source_commit=self.sha,
                             batches=[dict(row, batch=x) for x in validator.BATCHES],
                             external={x: dict(status="NOT_RUN") for x in validator.EXTERNAL})

    def check(self, manifest=None, ancestry=True):
        return validator.check(manifest or self.manifest, self.root, self.root, self.sha, lambda *_: ancestry)

    def test_deferred_integrations_never_become_complete(self):
        out = self.check()
        self.assertEqual(out["record_validation"], "PASS")
        self.assertEqual(out["readiness"], "BLOCKED")
        self.assertEqual(len(out["blocked_items"]), len(validator.EXTERNAL))
        self.assertEqual(out["release"], "NOT_AUTHORIZED")

    def test_unmerged_branches_and_missing_ancestry_block(self):
        self.manifest["batches"][0]["merge_status"] = "OPEN"
        self.assertIn("M1:REVIEW_OR_MERGE_PENDING", self.check()["blocked_items"])
        self.assertIn("M1:NOT_IN_CANDIDATE_SOURCE", self.check(ancestry=False)["blocked_items"])

    def test_invalid_bindings(self):
        for mode in ("candidate", "hash", "report_source", "raw_hash", "traversal", "missing_batch", "duplicate_batch", "missing_raw", "missing_file", "external_fake_pass"):
            with self.subTest(mode=mode):
                m = copy.deepcopy(self.manifest)
                row = m["batches"][0]
                if mode == "candidate": m["source_commit"] = "b" * 40
                elif mode == "hash": row["report_sha256"] = "0" * 64
                elif mode == "report_source": row["source_commit"] = "b" * 40
                elif mode == "raw_hash": row["evidence"] = [dict(path="raw.log", sha256="0" * 64)]
                elif mode == "traversal": row["report"] = "../report.json"
                elif mode == "missing_batch": m["batches"].pop()
                elif mode == "duplicate_batch": m["batches"][1]["batch"] = "M1"
                elif mode == "missing_raw": row["evidence"] = []
                elif mode == "missing_file": row["report"] = "absent.json"
                elif mode == "external_fake_pass": m["external"]["MYSQL"] = dict(status="PASS")
                with self.assertRaises(validator.InvalidEvidence): self.check(m)

    def test_local_failure_blocks_even_with_correct_hash(self):
        p = self.root / "report.json"
        report = json.loads(p.read_text())
        report["go_test"] = "FAIL"
        p.write_text(json.dumps(report))
        h = hashlib.sha256(p.read_bytes()).hexdigest()
        for row in self.manifest["batches"]: row["report_sha256"] = h
        self.assertIn("M1:go_test:NOT_PASSED", self.check()["blocked_items"])

    def test_oversize_report_rejected_before_whole_file_read(self):
        (self.root / "report.json").write_bytes(b"x" * ((1024 * 1024) + 1))
        with self.assertRaisesRegex(validator.InvalidEvidence, "REPORT_TOO_LARGE"):
            self.check()
        self.assertEqual(validator.file_hash(self.root / "raw.log"), hashlib.sha256((self.root / "raw.log").read_bytes()).hexdigest())

    def test_junction_and_root_ancestor_links_rejected(self):
        # Host symlink privileges are unavailable. Inject the filesystem metadata
        # result explicitly; this does not claim a native junction integration.
        with mock.patch.object(Path, "is_junction", lambda p: p == self.root, create=True):
            with self.assertRaisesRegex(validator.InvalidEvidence, "EVIDENCE_LINK_FORBIDDEN"):
                self.check()
        with mock.patch.object(Path, "is_symlink", lambda p: p == self.root.parent):
            with self.assertRaisesRegex(validator.InvalidEvidence, "EVIDENCE_LINK_FORBIDDEN"):
                self.check()
        junction = self.root / "junction" / "report.json"
        with mock.patch.object(Path, "is_junction", lambda p: p.name == "junction", create=True):
            with self.assertRaisesRegex(validator.InvalidEvidence, "EVIDENCE_LINK_FORBIDDEN"):
                validator.safe_file(self.root, "junction/report.json")

    def test_unknown_fields_not_echoed_and_fake_external_cannot_relax_release(self):
        self.manifest["synthetic-secret"] = "must-not-echo"
        self.assertNotIn("must-not-echo", json.dumps(self.check()))
        for name in validator.EXTERNAL:
            self.manifest["external"][name] = dict(status="PASS", environment="REAL_TARGET", source_commit=self.sha, path="raw.log", sha256=hashlib.sha256((self.root / "raw.log").read_bytes()).hexdigest())
        result = self.check()
        self.assertEqual(result["readiness"], "ELIGIBLE_FOR_INDEPENDENT_REVIEW")
        self.assertEqual(result["release"], "NOT_AUTHORIZED")
        self.assertIn("NOT_EVIDENCE_TRUTH", result["scope"])

    def test_real_local_git_ancestry_read_only(self):
        repo = self.root / "repo"
        repo.mkdir()
        def git(*args):
            return subprocess.check_output(["git", *args], cwd=repo, stderr=subprocess.DEVNULL).decode().strip()
        git("init", "--quiet")
        (repo / "synthetic.txt").write_text("synthetic-source")
        git("add", "--", "synthetic.txt")
        git("-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "synthetic fixture")
        sha = git("rev-parse", "HEAD")
        self.assertTrue(validator.ancestor(repo, sha, sha))
        self.assertEqual(git("status", "--porcelain"), "")

class ReportOutputChecks(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.reports, self.evidence, self.repo = [self.root / n for n in ('reports', 'evidence', 'repo')]
        for p in (self.reports, self.evidence, self.repo): p.mkdir()
        self.manifest = self.root / 'manifest.json'
        self.manifest.write_text('{}')
        self.target = self.reports / 'result.json'
        self.result = dict(record_validation='PASS', readiness='BLOCKED', blocked_items=['NOT_RUN'], release='NOT_AUTHORIZED')

    def write(self, output=None, directory=None):
        return validator.write_report(directory or self.reports, output or self.target, self.manifest, self.evidence, self.repo, self.result)

    def test_new_report_preserves_blocked_and_no_temporary_files(self):
        self.write()
        self.assertEqual(json.loads(self.target.read_text()), self.result)
        self.assertEqual(list(self.reports.iterdir()), [self.target])

    def test_existing_target_manifest_evidence_and_source_are_preserved(self):
        raw, source = self.evidence/'raw.log', self.repo/'source.py'
        for p in (self.target, raw, source): p.write_text('SENTINEL')
        for p in (self.target, self.manifest, raw, source):
            before = p.read_bytes()
            with self.subTest(path=p), self.assertRaises(validator.InvalidEvidence): self.write(p)
            self.assertEqual(p.read_bytes(), before)

    def test_directory_overlap_missing_traversal_and_wrong_extension_rejected(self):
        for directory in (self.repo, self.repo/'child', self.evidence, self.root, self.root/'missing'):
            with self.subTest(directory=directory), self.assertRaises(validator.InvalidEvidence):
                self.write(directory/'result.json', directory)
        for target in (Path('../result.json'), self.root/'outside.json', self.reports/'nested'/'result.json', self.reports/'source.py'):
            with self.subTest(target=target), self.assertRaises(validator.InvalidEvidence): self.write(target)

    def test_link_and_junction_metadata_rejected(self):
        for name, linked in (('is_symlink', self.target), ('is_junction', self.reports), ('is_junction', self.root)):
            with self.subTest(name=name, linked=linked), mock.patch.object(Path, name, lambda p: p == linked, create=True):
                with self.assertRaises(validator.InvalidEvidence): self.write()
        self.assertFalse(self.target.exists())

    def test_write_failure_and_publish_race_preserve_existing_bytes(self):
        with mock.patch.object(validator.os, 'fsync', side_effect=OSError('synthetic failure')):
            with self.assertRaises(OSError): self.write()
        self.assertFalse(self.target.exists())
        self.assertEqual(list(self.reports.iterdir()), [])
        real_link = validator.os.link
        def race(src, dst):
            Path(dst).write_bytes(b'CONCURRENT_SENTINEL')
            return real_link(src, dst)
        with mock.patch.object(validator.os, 'link', side_effect=race):
            with self.assertRaises(FileExistsError): self.write()
        self.assertEqual(self.target.read_bytes(), b'CONCURRENT_SENTINEL')
        self.assertEqual(list(self.reports.iterdir()), [self.target])

    def test_cli_writes_blocked_report_and_refuses_second_write(self):
        args=['--manifest',str(self.manifest),'--evidence-root',str(self.evidence),'--repo',str(self.repo),'--expected-source','a'*40,'--report-dir',str(self.reports),'--output',str(self.target)]
        with mock.patch.object(validator, 'check', return_value=self.result):
            self.assertEqual(validator.main(args), 3)
            before=self.target.read_bytes()
            self.assertEqual(validator.main(args), 2)
            self.assertEqual(before,self.target.read_bytes())

if __name__ == "__main__":
    unittest.main()
