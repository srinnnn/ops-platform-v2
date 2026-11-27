"""Offline command-contract tests; never connect to Docker or the company registry.

Run with Python 3 and Bash, e.g. python3 scripts/test_publish_bee_image.py.
These fixtures do not prove the BEE node's Harbor permissions.
"""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SOURCE = "1234567" + "a" * 33
IMAGE = "sha256:" + "b" * 64
REPOSITORY = "ic-harbor.baozun.com/rsc-1zu/rsc-1zu_ops-core"
TARGET = REPOSITORY + ":" + SOURCE[:7]
SCRIPT = Path(__file__).with_name("publish-bee-image.sh")
BASH = os.environ.get("BASH_TEST_EXECUTABLE", "bash")

DOCKER = r'''#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >> "$FIXTURE_ROOT/calls"
case "$1" in
  image)
    format=$4
    target=$5
    if [[ "$format" = '{{.Id}}' ]]; then
      if [[ "$CASE" = existing_conflict || "$CASE" = readback_mismatch ]]; then
        printf 'sha256:%064d\n' 1
      else
        echo "$FIXTURE_IMAGE"
      fi
    elif [[ "$format" = *RepoDigests* ]]; then
      if [[ "$CASE" != missing_digest ]]; then
        printf '%s@sha256:%064d\n' "$FIXTURE_REPOSITORY" 2
      fi
    elif [[ "$CASE" = wrong_source || ( "$CASE" = remote_wrong_source && "$target" != "$FIXTURE_IMAGE" ) ]]; then
      printf '%040d\n' 1
    else
      echo "$FIXTURE_SOURCE"
    fi
    ;;
  pull)
    count=0
    [[ ! -f "$FIXTURE_ROOT/pulls" ]] || count=$(cat "$FIXTURE_ROOT/pulls")
    count=$((count + 1))
    echo "$count" > "$FIXTURE_ROOT/pulls"
    if [[ "$count" = 1 ]]; then
      case "$CASE" in
        existing|existing_conflict) exit 0 ;;
        auth) echo 'unauthorized: authentication required' >&2; exit 1 ;;
        denied) echo 'denied: requested access to the resource is denied' >&2; exit 1 ;;
        network) echo 'context deadline exceeded' >&2; exit 1 ;;
        repository_absent) echo 'name unknown: repository name not known to registry' >&2; exit 1 ;;
        *) echo 'manifest unknown: manifest unknown' >&2; exit 1 ;;
      esac
    fi
    [[ "$CASE" != readback_failure ]] || exit 1
    ;;
  tag) exit 0 ;;
  push) [[ "$CASE" != push_failure ]] || exit 1 ;;
  *) exit 98 ;;
esac
'''


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="core-harbor-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "scripts").mkdir()
        (self.root / "dist/bee").mkdir(parents=True)
        (self.root / "bin").mkdir()
        shutil.copyfile(SCRIPT, self.root / "scripts/publish-bee-image.sh")
        (self.root / "dist/bee/image.id").write_text(IMAGE + "\n")
        self.write_executable("docker", DOCKER)
        self.write_executable("git", '''#!/usr/bin/env bash
set -eu
case "$1" in
  rev-parse) echo "$FIXTURE_SOURCE" ;;
  status)
    [[ "$CASE" != status_failure ]] || exit 1
    [[ "$CASE" != dirty ]] || echo ' M Jenkinsfile'
    ;;
  *) exit 99 ;;
esac
''')
        self.env = dict(os.environ, PATH=str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                        FIXTURE_ROOT=self.root.as_posix(), FIXTURE_SOURCE=SOURCE,
                        FIXTURE_IMAGE=IMAGE, FIXTURE_REPOSITORY=REPOSITORY,
                        BRANCH_NAME="main", GIT_COMMIT=SOURCE, CHANGE_ID="", CASE="new")

    def write_executable(self, name, content):
        path = self.root / "bin" / name
        path.write_text(content, encoding="utf-8", newline="\n")
        path.chmod(0o755)

    def run_publish(self, case="new", args=("--execute",), **env):
        self.env.update(CASE=case, **env)
        # The shell fixtures remain explicit even when Git Bash resets PATH.
        command = (
            'git() { "$FIXTURE_ROOT/bin/git" "$@"; }; export -f git; '
            'docker() { "$FIXTURE_ROOT/bin/docker" "$@"; }; export -f docker; '
            'bash scripts/publish-bee-image.sh "$@"'
        )
        result = subprocess.run([BASH, "-c", command, "publish-fixture", *args],
                                cwd=self.root, env=self.env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)
        calls = self.root / "calls"
        self.calls = calls.read_text().splitlines() if calls.exists() else []
        receipt = self.root / "dist/bee/published-image.txt"
        self.receipt = receipt.read_text() if receipt.exists() else ""
        return result

    def assert_no_write(self):
        self.assertFalse(any(c.startswith(("tag ", "push ")) for c in self.calls))

    def test_default_and_explicit_dry_run(self):
        for args in ((), ("--dry-run",)):
            with self.subTest(args=args):
                self.assertEqual(self.run_publish(args=args).returncode, 0)
                self.assertFalse(any(c.startswith(("pull ", "tag ", "push ")) for c in self.calls))

    def test_publish_and_readback(self):
        result = self.run_publish()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("result=VERIFIED", self.receipt)
        self.assertIn("image=" + TARGET, self.receipt)
        self.assertEqual(self.calls.count("push " + TARGET), 1)
        self.assertEqual(self.calls.count("pull " + TARGET), 2)
        self.assertIn("tag " + IMAGE + " " + TARGET, self.calls)

    def test_absent_repository(self):
        result = self.run_publish("repository_absent")
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_existing_same_image_skips_push(self):
        result = self.run_publish("existing")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assert_no_write()
        self.assertIn("result=VERIFIED", self.receipt)

    def test_existing_other_image_rejected(self):
        result = self.run_publish("existing_conflict")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("IMAGE_TAG_CONFLICT", result.stdout)
        self.assert_no_write()

    def test_uncertain_preflight_never_pushes(self):
        for case in ("auth", "denied", "network"):
            with self.subTest(case=case):
                (self.root / "pulls").unlink(missing_ok=True)
                result = self.run_publish(case)
                self.assertNotEqual(result.returncode, 0)
                self.assert_no_write()
                self.assertIn("result=NOT_DISPATCHED", self.receipt)

    def test_push_failure_is_unknown_and_not_retried(self):
        result = self.run_publish("push_failure")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls.count("push " + TARGET), 1)
        self.assertIn("result=UNKNOWN", self.receipt)

    def test_readback_failures_never_report_verified(self):
        for case in ("readback_failure", "readback_mismatch", "remote_wrong_source", "missing_digest"):
            with self.subTest(case=case):
                (self.root / "pulls").unlink(missing_ok=True)
                result = self.run_publish(case)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("result=VERIFIED", self.receipt)
                self.assertIn("result=PUSHED_UNVERIFIED", self.receipt)

    def test_wrong_source_and_dirty_checkout_rejected(self):
        for case in ("wrong_source", "dirty", "status_failure"):
            with self.subTest(case=case):
                self.assertNotEqual(self.run_publish(case).returncode, 0)
                self.assert_no_write()

    def test_wrong_job_commit_or_change_request_rejected(self):
        for override, error in (
            ({"BRANCH_NAME": "codex/test"}, "MAIN_BRANCH_REQUIRED"),
            ({"GIT_COMMIT": "0" * 40}, "CHECKOUT_COMMIT_MISMATCH"),
            ({"CHANGE_ID": "46"}, "CHANGE_REQUEST_NOT_ALLOWED"),
        ):
            with self.subTest(override=override):
                self.env.update(BRANCH_NAME="main", GIT_COMMIT=SOURCE, CHANGE_ID="")
                result = self.run_publish(**override)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stdout)
                self.assertFalse(any(c.startswith(("pull ", "tag ", "push ")) for c in self.calls))
                self.assert_no_write()

    def test_missing_checkout_metadata_stops_before_registry_access(self):
        for absent in (True, False):
            with self.subTest(absent=absent):
                self.env.pop("GIT_COMMIT", None)
                if not absent:
                    self.env["GIT_COMMIT"] = ""
                result = self.run_publish()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("CHECKOUT_COMMIT_REQUIRED", result.stdout)
                self.assertFalse(any(c.startswith(("pull ", "tag ", "push ")) for c in self.calls))

    def test_invalid_checkout_metadata_stops_before_registry_access(self):
        for value in (SOURCE[:7], SOURCE + "\n", "g" * 40):
            with self.subTest(value=value):
                result = self.run_publish(GIT_COMMIT=value)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("CHECKOUT_COMMIT_INVALID", result.stdout)
                self.assertFalse(any(c.startswith(("pull ", "tag ", "push ")) for c in self.calls))

    def test_invalid_mode_rejected(self):
        self.assertNotEqual(self.run_publish(args=("--push-all",)).returncode, 0)
        self.assert_no_write()

    def test_invalid_image_id_rejected(self):
        (self.root / "dist/bee/image.id").write_text("ops-core:some-tag\n")
        self.assertNotEqual(self.run_publish().returncode, 0)
        self.assert_no_write()

    def test_output_directory_symlink_rejected_without_touching_target(self):
        output = self.root / "dist/bee"
        saved = self.root / "saved"
        output.rename(saved)
        receipt = saved / "published-image.txt"
        receipt.write_text("preserve this unrelated output\n")
        try:
            output.symlink_to(saved, target_is_directory=True)
        except OSError as exc:
            if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows host does not permit creating symbolic links")
            raise
        result = self.run_publish()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("OUTPUT_DIRECTORY_SYMLINK", result.stdout)
        self.assertEqual(receipt.read_text(), "preserve this unrelated output\n")
        self.assert_no_write()


if __name__ == "__main__":
    unittest.main(verbosity=2)
