"""Exercise the installed acceptance CLI against synthetic data in disposable Git repos."""
import struct
import zlib
import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


CHECKER = Path(__file__).resolve().with_name("check_acceptance.py")
# Synthetic 8 x 8 grayscale PNG.
def _png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


PNG = (b"\x89PNG\r\n\x1a\n"
       + _png_chunk(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 0, 0, 0, 0))
       + _png_chunk(b"IDAT", zlib.compress(b"".join(b"\0" + bytes(range(i, i+8)) for i in range(0, 64, 8))))
       + _png_chunk(b"IEND", b""))


def save(path, value):
    content = value if isinstance(value, bytes) else json.dumps(value).encode()
    path.write_bytes(content)
    return {"path": path.name, "sha256": hashlib.sha256(content).hexdigest()}


class AcceptanceCLI(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "repo"
        self.root.mkdir()
        self.lock = self.base / "lock.json"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.requirements = self.root / "REQUIREMENTS.md"
        self.requirements.write_bytes(b"## VIEW Open page\n## SAVE Save item\n")
        self.product = self.root / "app.txt"
        self.product.write_bytes(b"version one\n")
        save(self.root / "ACCEPTANCE.yaml", {
            "version": 1, "scope": "sample", "environment": "STAGING", "technical_review": True,
            "trees": ["app.txt"], "standards": [],
            "cases": [
                {"id": "VIEW", "title": "Open", "check": "Open page", "expect": {"visible": True},
                 "proof": ["screenshot"]},
                {"id": "SAVE", "title": "Save", "check": "Save once", "expect": {"duplicate": False},
                 "proof": ["record"]},
            ],
        })
        self.git("init", "-q")
        self.commit()
        self.cli("freeze")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, env=self.env, check=True, timeout=15)

    def commit(self):
        self.git("add", ".")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "-qm", "Synthetic fixture")

    def cli(self, action, *args, blocked=None):
        cmd = [sys.executable, "-B", "-X", "utf8", str(CHECKER), action,
               "--root", str(self.root), "--contract", "ACCEPTANCE.yaml", *args]
        if action != "ci":
            cmd.extend(["--lock", str(self.lock)])
        result = subprocess.run(cmd, cwd=self.base, env=self.env, capture_output=True,
                                text=True, encoding="utf-8", timeout=30)
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 1 if blocked else 0, output)
        if blocked:
            self.assertIn("BLOCKED", result.stderr)
            self.assertIn(blocked, result.stderr, output)
        return result.stdout

    def bundle(self, phase, *, author="Builder", version="sample-1", run=None):
        folder = self.base / phase
        folder.mkdir(exist_ok=True)
        path = folder / "bundle.json"
        source = self.cli("fingerprint").split()[-1]
        env = "CANDIDATE" if phase == "release" else "STAGING"
        run = run or phase + "-01"
        observed = {"VIEW": {"visible": True}, "SAVE": {"duplicate": False}}
        common = {"source": source, "run": run, "environment": env}
        record = dict(common, case="SAVE", observed=observed["SAVE"], receipt="sample-01",
                      timestamp="2026-01-01T00:00:00Z")
        doc = dict(common, phase=phase, version=version, author=author,
                   policy=json.loads(self.lock.read_bytes())["policy"], observations=observed,
                   proof={"VIEW": {"screenshot": save(folder / "view.png", PNG)},
                          "SAVE": {"record": save(folder / "save.json", record)}}, reviews={})
        if phase == "verify":
            receipt = json.loads((self.root / "receipt.json").read_bytes())
            deployment = dict(common, version=doc["version"], candidate=receipt["bundle_digest"],
                              release_id="sample-release", ready=True)
            doc["deployment"] = save(folder / "deployment.json", deployment)
        self.review(path, doc)
        return path, doc

    def review(self, path, doc):
        save(path, doc)
        target = self.cli("review-target", "--evidence", str(path)).split()[-1]
        for role in ("product", "technical"):
            review = dict(reviewer=role + "-reviewer", role=role, target=target, verdict="PASS",
                          blockers=[], notes="Checked sample")
            if role == "product":
                review.update(black_box=True, cases={"VIEW": "PASS", "SAVE": "PASS"})
            doc["reviews"][role] = save(path.parent / (role + ".json"), review)
        save(path, doc)

    def release(self):
        path, _ = self.bundle("release")
        self.cli("release", "--evidence", str(path), "--receipt", "receipt.json")
        return path

    def test_evidence_is_explicit_for_receipt_checks(self):
        for action in ("ci", "diagnose", "release"):
            with self.subTest(action=action):
                self.cli(action, blocked="--evidence")

    def test_full_cycle_and_wrong_environment(self):
        plan = self.cli("plan")
        self.assertIn("VIEW Open page", plan)
        self.assertIn("SAVE Save once", plan)
        candidate = self.release()
        self.cli("ci", "--evidence", "receipt.json")
        path, doc = self.bundle("verify")
        args = ("verify", "--evidence", str(path), "--receipt", "receipt.json",
                "--candidate", str(candidate))
        self.cli(*args)
        save(path, dict(doc, environment="CANDIDATE"))
        self.cli(*args, blocked="不能混用候选和部署后证据")

    def test_verify_rechecks_candidate_files_and_receipt(self):
        candidate = self.release()
        path, _ = self.bundle("verify")
        args = ("verify", "--evidence", str(path), "--receipt", "receipt.json")
        self.cli(*args, blocked="--candidate")
        inside = shutil.copytree(candidate.parent, self.root / "candidate")
        self.cli(*args, "--candidate", str(inside / candidate.name), blocked="仓库外")
        args += ("--candidate", str(candidate))
        screenshot = candidate.parent / "view.png"
        screenshot.write_bytes(PNG + b"changed")
        self.cli(*args, blocked="view.png 证据摘要不匹配")
        screenshot.write_bytes(PNG)
        receipt_path = self.root / "receipt.json"
        receipt = json.loads(receipt_path.read_bytes())
        receipt["review_digest"] = hashlib.sha256(b"other review").hexdigest()
        save(receipt_path, receipt)
        self.cli(*args, blocked="候选原件与回执不一致")

    def test_verify_needs_same_version_separate_run_and_reviewed_deployment(self):
        candidate = self.release()
        args = ("verify", "--receipt", "receipt.json", "--candidate", str(candidate))
        for changes in ({"version": "sample-2"}, {"run": "release-01"}, {"run": "RELEASE-01"}):
            with self.subTest(**changes):
                path, _ = self.bundle("verify", **changes)
                self.cli(*args, "--evidence", str(path), blocked="部署版本与候选不同或复用了候选运行编号")
        path, doc = self.bundle("verify")
        deployment = path.parent / "deployment.json"
        changed = dict(json.loads(deployment.read_bytes()), release_id="other-deployment")
        doc["deployment"] = save(deployment, changed)
        save(path, doc)
        self.cli(*args, "--evidence", str(path), blocked="复审版本不符")

    def test_reviews_bind_all_authors_and_require_independence(self):
        path, doc = self.bundle("release", author=["Builder", "Editor"])
        args = ("release", "--evidence", str(path))
        self.cli(*args)
        save(path, dict(doc, author=["Builder", "Other"]))
        self.cli(*args, blocked="复审版本不符")
        save(path, dict(doc, author="Builder,Editor"))
        self.cli(*args, blocked="多人用数组")
        for role, author in [("product", "BUILDER"), ("technical", "editor")]:
            with self.subTest(role=role):
                review = path.parent / (role + ".json")
                original = review.read_bytes()
                changed = copy.deepcopy(doc)
                changed["reviews"][role] = save(review, dict(json.loads(original), reviewer=author))
                save(path, changed)
                self.cli(*args, blocked=role + " 未独立复审")
                review.write_bytes(original)

    def test_original_evidence_must_stay_outside_worktree(self):
        path, doc = self.bundle("release")
        inside = shutil.copytree(path.parent, self.root / "evidence")
        self.cli("release", "--evidence", str(inside / path.name), blocked="仓库")
        # Sign an external bundle, then copy it unchanged so that just its screenshot is in Git.
        (path.parent / "repo").mkdir()
        (path.parent / "repo" / "view.png").write_bytes(PNG)
        doc["proof"]["VIEW"]["screenshot"]["path"] = "repo/view.png"
        self.review(path, doc)
        self.cli("release", "--evidence", str(path))
        shutil.copytree(path.parent, self.base, dirs_exist_ok=True)
        self.cli("release", "--evidence", str(self.base / path.name), blocked="仓库")

    def test_cannot_remove_candidate_author_from_live_review(self):
        path, _ = self.bundle("release", author=["Builder", "Editor"])
        self.cli("release", "--evidence", str(path), "--receipt", "receipt.json")
        live, doc = self.bundle("verify", author="Builder")
        review_path = live.parent / "product.json"
        review = json.loads(review_path.read_bytes())
        doc["reviews"]["product"] = save(review_path, dict(review, reviewer="Editor"))
        save(live, doc)
        self.cli("verify", "--evidence", str(live), "--receipt", "receipt.json",
                 "--candidate", str(path), blocked="实现者名单不一致")

    def test_frozen_requirements_cannot_change(self):
        self.requirements.write_bytes(b"## VIEW New requirement\n## SAVE Save item\n")
        self.cli("plan", blocked="基线已变化")

    def test_release_rejects_invalid_evidence(self):
        path, doc = self.bundle("release")
        args = ("release", "--evidence", str(path))
        self.cli(*args)
        missing = copy.deepcopy(doc)
        del missing["observations"]["SAVE"]
        save(path, missing)
        self.assertIn("MISSING SAVE", self.cli(*args, blocked="差异或证据不足 SAVE"))
        missing = copy.deepcopy(doc)
        del missing["proof"]["SAVE"]["record"]
        save(path, missing)
        self.cli(*args, blocked="SAVE 证据类别不完整")
        save(path, doc)
        (path.parent / "view.png").write_bytes(PNG + b"changed")
        self.cli(*args, blocked="view.png 证据摘要不匹配")

    def test_old_receipt_rejected_for_dirty_and_committed_product_changes(self):
        self.release()
        self.product.write_bytes(b"version two\n")
        self.cli("ci", "--evidence", "receipt.json", blocked="未提交改动")
        self.commit()
        self.cli("ci", "--evidence", "receipt.json", blocked="缺少同版本验收回执")


if __name__ == "__main__":
    unittest.main()
