"""Exercise the actual Jenkins packaging shell with offline Go/Docker fixtures.

No registry, Docker daemon, credentials or company GVM are accessed.
The real base packaging and config checks run against the offline fixtures.
"""
from contextlib import suppress
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SOURCE = "1234567" + "a" * 33
IMAGE = "sha256:" + "b" * 64
TARGET = "alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-core:" + SOURCE[:7]
DIGEST = "sha256:" + format(2, "064x")
ROLLBACK = TARGET.rsplit(":", 1)[0] + "@" + DIGEST
BASH = os.environ.get("BASH_TEST_EXECUTABLE", "bash")


class HostPipelineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="core-host-pipeline-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "bin").mkdir()
        (self.root / "scripts").mkdir()
        (self.root / "config").mkdir()
        # The packaging contract substitutes this marker; it does not need an
        # actual deployment profile to test the shell and checksum boundaries.
        (self.root / "config/bee-sit.json").write_bytes(
            b'{"source_version": "@CORE_SOURCE_SHA@", "operation_receipts": true, "operation_receipt_uploads": true}\n'
        )
        for name in ("build-base-bee.sh", "check-base-config.py"):
            shutil.copyfile(ROOT / "scripts" / name, self.root / "scripts" / name)
        for name in ("go.mod", "go.sum"):
            (self.root / name).write_text("offline fixture\n")
        pipeline = (ROOT / "Jenkinsfile").read_text(encoding="utf-8")
        self.assertNotIn("docker rmi --force", pipeline)
        self.registry = re.search(r'^\s*HARBOR_ADDR\s*=\s*"([^"]+)"', pipeline, re.M).group(1)
        stage = pipeline.split("stage('打包&上传镜像')", 1)[1]
        # Both checkout layouts call the same two-phase release script.
        prepare = re.search(r"sh 'bash (?:backend/)?scripts/jenkins-bee-image.sh prepare'", stage)
        publish = re.search(r"sh 'bash (?:backend/)?scripts/jenkins-bee-image.sh publish'", stage)
        self.assertIsNotNone(prepare)
        self.assertIsNotNone(publish)
        self.assertLess(stage.index("previous.buildVariables.get('OPS_CORE_PREPUSH_RECEIPT')"), prepare.start())
        self.assertIn("currentBuild.previousBuild", stage)
        self.assertIn("OPS_CORE_PRIOR_RECEIPTS=", stage)
        self.assertLess(prepare.end(), stage.index("archiveArtifacts"))
        self.assertLess(stage.index("archiveArtifacts"), stage.index("env.OPS_CORE_PREPUSH_RECEIPT = receipt\n"))
        self.assertLess(stage.index("env.OPS_CORE_PREPUSH_RECEIPT = receipt\n"), publish.start())
        self.assertIn("name: 'PUBLISH_CORE_IMAGE', defaultValue: false", pipeline)
        self.assertLess(stage.index("if (params.PUBLISH_CORE_IMAGE)"), publish.start())
        self.assertLess(publish.end(), stage.rindex("archiveArtifacts"))
        self.assertIn("disableConcurrentBuilds()", pipeline)
        script = (ROOT / "scripts/jenkins-bee-image.sh").read_text(encoding="utf-8")
        self.assertEqual(script.count("source /service/software/gvm/gvm.sh"), 1)
        script = script.replace("source /service/software/gvm/gvm.sh", 'source "$FIXTURE_ROOT/gvm.sh"')
        (self.root / "scripts/jenkins-bee-image.sh").write_bytes(script.encode("utf-8"))
        (self.root / "gvm.sh").write_bytes(b'''set +e
[[ "$CASE" != source_failure ]] || return 1
gvm() { printf 'gvm %s\\n' "$*" >> "$FIXTURE_ROOT/calls"; [[ "$CASE" != gvm_failure ]]; }
''')
        self.executable("git", '''#!/usr/bin/env bash
set -eu
case "$1" in
  rev-parse) if [[ "$CASE" = wrong_source ]]; then printf '%040d\\n' 1; else echo "$FIXTURE_SOURCE"; fi ;;
  status) [[ "$CASE" != dirty ]] || echo ' M go.mod' ;;
  *) exit 97 ;;
esac
''')
        self.executable("go", '''#!/usr/bin/env bash
set -eu
printf 'go %s\\n' "$*" >> "$FIXTURE_ROOT/calls"
case "$1" in
  env) if [[ "$CASE" = wrong_go ]]; then echo go1.25.9; else echo go1.26.8; fi ;;
  mod) [[ "$CASE" != "mod_$2" ]] || exit 31 ;;
  build)
    [[ "$CASE" != compile_failure ]] || exit 32
    while [[ "$1" != -o ]]; do shift; done
    printf 'offline binary fixture\\n' > "$2"
    ;;
  version)
    if [[ "$CASE" = wrong_build_tag ]]; then echo 'build   -tags=timetzdata'; else echo 'build   -tags=timetzdata,baseplatform'; fi
    ;;
  *) exit 98 ;;
esac
''')
        self.executable("docker", '''#!/usr/bin/env bash
set -eu
printf 'docker %s\\n' "$*" >> "$FIXTURE_ROOT/calls"
case "$1" in
  images) ;;
  build)
    [[ "$CASE" != package_failure ]] || exit 41
    cp dist/bee/build-info.txt "$FIXTURE_ROOT/image-build-info"
    ;;
  image)
    if [[ "$4" = '{{.Id}}' ]]; then
      if [[ ( "$CASE" = readback_mismatch && -f "$FIXTURE_ROOT/pulled" ) || "$CASE" = other_image || ( "$CASE" = wrong_pinned_id && "$5" = "$FIXTURE_ROLLBACK" ) ]]; then
        printf 'sha256:%064d\\n' 1
      else echo "$FIXTURE_IMAGE"; fi
    elif [[ "$4" = *org.opencontainers.image.source* ]]; then
      if [[ "$CASE" = wrong_repository ]]; then echo incorrect; else echo 'https://git.baozun.com/rsc-1zu/ops-core'; fi
    elif [[ "$4" = *Config.Labels* ]]; then
      if [[ "$CASE" = wrong_label ]]; then echo incorrect; else echo "$FIXTURE_SOURCE"; fi
    else
      case "$CASE" in
        missing_digest) printf 'unrelated.example/repo@sha256:%064d\\n' 2 ;;
        invalid_digest) printf '%s@sha256:bad\\n' "${FIXTURE_TARGET%:*}" ;;
        multiple_digests) printf '%s@sha256:%064d\\n' "${FIXTURE_TARGET%:*}" 2 "${FIXTURE_TARGET%:*}" 3 ;;
        *) printf '%s@sha256:%064d\\n' "${FIXTURE_TARGET%:*}" 2 ;;
      esac
    fi
    ;;
  run)
    if [[ "$*" = *"--entrypoint /bin/cat"* ]]; then
      if [[ "$CASE" = wrong_build_info ]]; then echo other; else cat "$FIXTURE_ROOT/image-build-info"; fi
      exit 0
    fi
    [[ "$CASE" != version_failure ]] || exit 42
    if [[ "$CASE" = wrong_version ]]; then echo 'ops-core Go source=wrong'; else echo "ops-core Go source=$FIXTURE_SOURCE"; fi
    ;;
  push)
    [[ "$CASE" != push_failure ]] || exit 43
    printf '%s\\n' "$FIXTURE_DIGEST" > "$FIXTURE_ROOT/registered"
    [[ "$CASE" = missing_push_digest ]] ||
        printf '%s: digest: %s size: 1234\\n' "${FIXTURE_TARGET##*:}" "$FIXTURE_DIGEST"
    ;;
  pull)
    if [[ ! -f "$FIXTURE_ROOT/registered" ]]; then
      if [[ "$CASE" = registry_unknown ]]; then echo 'unauthorized' >&2; exit 1; fi
      echo "Error response from daemon: manifest for $2 not found: manifest unknown: manifest unknown" >&2
      exit 1
    fi
    [[ "$CASE" != pull_failure ]] || exit 44
    [[ -f "$FIXTURE_ROOT/registered" ]]
    if [[ "$2" == "$FIXTURE_ROLLBACK" ]]; then
      [[ "$CASE" != rollback_pull_failure ]] || exit 45
    else
      [[ "$2" == "$FIXTURE_TARGET" ]]
    fi
    touch "$FIXTURE_ROOT/pulled"
    if [[ "$CASE" = wrong_pull_digest || ( "$CASE" = wrong_pinned_digest && "$2" = "$FIXTURE_ROLLBACK" ) ]]; then printf 'Digest: sha256:%064d\\n' 3
    else printf 'Digest: %s\\n' "$FIXTURE_DIGEST"; fi
    ;;
  *) exit 99 ;;
esac
''')

    def executable(self, name, content):
        path = self.root / "bin" / name
        path.write_bytes(content.encode("utf-8"))
        path.chmod(0o755)

    def run_case(self, case, revision=SOURCE, prior=None, archive_succeeds=True, between_phases=None, publish=True):
        env = dict(os.environ, FIXTURE_ROOT=self.root.as_posix(),
                   FIXTURE_SOURCE=revision, FIXTURE_IMAGE=IMAGE, FIXTURE_TARGET=TARGET,
                   FIXTURE_DIGEST=DIGEST, FIXTURE_ROLLBACK=ROLLBACK,
                   GIT_COMMIT=revision, GO_VERSION="go1.26", HARBOR_ADDR=self.registry,
                   PROJECT_NAME="rsc-1zu", APP_NAME="ops-core", CASE=case)
        # Git Bash startup may prepend its own executables to PATH. Exported
        # functions keep all three external boundaries isolated in child Bash.
        cmd = 'export PATH=' + shlex.quote((self.root / "bin").as_posix()) + ':"$PATH"; '
        for name in ("git", "go", "docker"):
            cmd += name + '() { "$FIXTURE_ROOT/bin/' + name + '" "$@"; }; export -f ' + name + '; '
        cmd += 'python3() { ' + shlex.quote(Path(sys.executable).as_posix()) + ' "$@"; }; export -f python3; '
        # The simulated controller is separate from dist/, which can disappear between runs.
        controller = self.root / "controller-archived-receipt"
        if prior is None:
            prior = controller.read_text() if controller.exists() else ""
        env["OPS_CORE_PRIOR_RECEIPTS"] = prior

        def phase(name):
            return subprocess.run([BASH, "-c", cmd + "bash scripts/jenkins-bee-image.sh " + name],
                                  cwd=self.root, env=env, universal_newlines=True, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, timeout=30)

        result = phase("prepare")
        if result.returncode == 0:
            receipt = (self.root / "dist/bee/prepush-receipt.txt").read_bytes()
            if archive_succeeds:
                controller.write_bytes(receipt)
                env["OPS_CORE_PREPUSH_RECEIPT"] = receipt.decode().strip()
                if between_phases:
                    between_phases(env)
                if publish:
                    result = phase("publish")
            else:
                result = subprocess.CompletedProcess(result.args, 1, "simulated prepush archive failure")
        calls = self.root / "calls"
        self.calls = calls.read_text().splitlines() if calls.exists() else []
        return result

    def test_success_compiles_before_packaging_then_pushes_and_reads_back(self):
        result = self.run_case("success")
        self.assertEqual(result.returncode, 0, result.stdout)
        compile_index = next(i for i, c in enumerate(self.calls) if c.startswith("go build "))
        package_index = next(i for i, c in enumerate(self.calls) if c.startswith("docker build "))
        self.assertLess(compile_index, package_index)
        self.assertTrue(self.calls[package_index].endswith(' -f Dockerfile.base ./'))
        self.assertIn("--build-arg CORE_SOURCE_REPOSITORY=https://git.baozun.com/rsc-1zu/ops-core", self.calls[package_index])
        self.assertFalse(any(c.startswith(('docker images ', 'docker rmi ')) for c in self.calls))
        digest_ref = TARGET.rsplit(':',1)[0] + '@sha256:' + format(2,'064x')
        self.assertEqual((self.root / "dist/bee/new-image-digest.txt").read_text().strip(),
                         "new_image_digest_ref=" + digest_ref)
        self.assertIn("--build-arg CORE_SOURCE_SHA=" + SOURCE, self.calls[package_index])
        self.assertEqual(self.calls.count("docker push " + TARGET), 1)
        self.assertEqual(self.calls.count("docker pull " + TARGET), 3)
        self.assertEqual(self.calls.count("docker pull " + ROLLBACK), 1)
        self.assertLess(self.calls.index("docker push " + TARGET), self.calls.index("docker pull " + TARGET, self.calls.index("docker push " + TARGET)))
        self.assertIn("go mod verify", self.calls)
        self.assertIn("source_commit=" + SOURCE, (self.root / "dist/bee/build-info.txt").read_text())
        self.assertIn("build_tags=timetzdata,baseplatform", (self.root / "dist/bee/build-info.txt").read_text())
        self.assertIn(SOURCE, (self.root / "dist/bee/config.json").read_text())
        self.assertNotIn("@CORE_SOURCE_SHA@", (self.root / "dist/bee/config.json").read_text())

    def test_missing_config_does_not_package_or_push_and_removes_stale_config(self):
        self.assertEqual(self.run_case("success").returncode, 0)
        (self.root / "registered").unlink()
        (self.root / "config/bee-sit.json").unlink()
        (self.root / "calls").unlink()
        result = self.run_case("success")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertFalse((self.root / "dist/bee/config.json").exists())
        self.assertFalse(any(c.startswith(("docker build ", "docker push ")) for c in self.calls))

    def test_preparation_failures_do_not_package_or_push(self):
        for case in ("source_failure", "gvm_failure", "wrong_source", "mod_download", "wrong_go", "dirty", "mod_verify", "compile_failure", "wrong_build_tag"):
            with self.subTest(case=case):
                with suppress(FileNotFoundError):
                    (self.root / "calls").unlink()
                result = self.run_case(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertFalse(any(c.startswith(("docker build ", "docker push ")) for c in self.calls))

    def test_packaging_or_version_failures_do_not_push(self):
        for case in ("package_failure", "version_failure", "wrong_version", "wrong_label", "wrong_repository"):
            with self.subTest(case=case):
                with suppress(FileNotFoundError):
                    (self.root / "calls").unlink()
                result = self.run_case(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_build_only_archives_receipt_without_writing_the_registry(self):
        result = self.run_case("success", publish=False)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertTrue((self.root / "controller-archived-receipt").exists())
        self.assertFalse((self.root / "registered").exists())
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_isolated_candidate_branch_refuses_publication_after_build(self):
        def candidate_branch(env):
            env["BRANCH_NAME"] = "codex/v2-base-core"

        result = self.run_case("success", between_phases=candidate_branch)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CORE_CANDIDATE_PUBLISH_FORBIDDEN", result.stdout)
        self.assertTrue((self.root / "controller-archived-receipt").exists())
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_disabled_receipt_uploads_fail_before_packaging(self):
        config = self.root / "config/bee-sit.json"
        config.write_text(config.read_text().replace('"operation_receipt_uploads": true', '"operation_receipt_uploads": false'))
        result = self.run_case("success")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("must explicitly enable operation_receipt_uploads", result.stdout)
        self.assertFalse(any(c.startswith(("docker build ", "docker push ")) for c in self.calls))

    def test_push_failure_stops_without_retry(self):
        result = self.run_case("push_failure")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.calls.count("docker push " + TARGET), 1)
        self.assertEqual(self.calls.count("docker pull " + TARGET), 2)

    def test_remote_readback_failure_or_mismatch_fails(self):
        for case in ("pull_failure", "readback_mismatch", "missing_digest", "invalid_digest", "multiple_digests",
                     "wrong_pull_digest", "rollback_pull_failure", "wrong_pinned_id", "wrong_pinned_digest"):
            with self.subTest(case=case):
                for name in ("calls", "pulled", "registered"):
                    with suppress(FileNotFoundError):
                        (self.root / name).unlink()
                result = self.run_case(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(self.calls.count("docker push " + TARGET), 1)
                self.assertEqual(self.calls.count("docker pull " + TARGET), 3)

    def test_existing_short_tag_is_not_overwritten_even_for_a_different_full_sha(self):
        self.assertEqual(self.run_case("success").returncode, 0)
        recorded = (self.root / "dist/bee/new-image-digest.txt").read_bytes()
        # Jenkins archives the artifact in a build-specific location.
        archived = self.root / "archive-build-one.txt"
        archived.write_bytes(recorded)
        (self.root / "calls").unlink()
        collision = self.run_case("success", revision=SOURCE[:7] + "c" * 33)
        self.assertNotEqual(collision.returncode, 0, collision.stdout)
        self.assertIn("CORE_EXISTING_TAG_WITHOUT_MATCHING_BUILD_RECEIPT", collision.stdout)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))
        self.assertFalse((self.root / "dist/bee/new-image-digest.txt").exists())
        self.assertEqual(archived.read_text().strip(), f"new_image_digest_ref={ROLLBACK}")

    def test_unknown_registry_state_fails_before_push(self):
        result = self.run_case("registry_unknown")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_missing_push_digest_fails_without_retry_or_archive(self):
        result = self.run_case("missing_push_digest")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.calls.count("docker push " + TARGET), 1)
        self.assertEqual(self.calls.count("docker pull " + TARGET), 2)
        self.assertFalse((self.root / "dist/bee/new-image-digest.txt").exists())

    def test_failed_prepublication_archive_never_writes_the_registry(self):
        result = self.run_case("success", archive_succeeds=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))
        self.assertFalse((self.root / "registered").exists())

    def test_recovers_original_image_without_rebuild_or_repush_in_fresh_workspace(self):
        for first_case in ("missing_push_digest", "pull_failure", "rollback_pull_failure", "success"):
            with self.subTest(first_case=first_case):
                for name in ("registered", "pulled", "controller-archived-receipt", "calls"):
                    with suppress(FileNotFoundError):
                        (self.root / name).unlink()
                first = self.run_case(first_case)
                # A successful shell followed by Jenkins archive loss is the fourth scenario.
                self.assertEqual(first.returncode == 0, first_case == "success", first.stdout)
                self.assertTrue((self.root / "registered").exists())
                self.assertEqual(self.calls.count("docker push " + TARGET), 1)
                proof = (self.root / "controller-archived-receipt").read_bytes()
                info = (self.root / "image-build-info").read_bytes()
                shutil.rmtree(self.root / "dist")
                (self.root / "calls").unlink()
                second = self.run_case("success")
                self.assertEqual(second.returncode, 0, second.stdout)
                self.assertEqual(self.calls.count("docker pull " + ROLLBACK), 1)
                self.assertFalse(any(c.startswith(("go ", "docker build ", "docker push ")) for c in self.calls))
                self.assertEqual((self.root / "dist/bee/prepush-receipt.txt").read_bytes(), proof)
                self.assertEqual((self.root / "dist/bee/build-info.txt").read_bytes(), info)
                self.assertEqual((self.root / "dist/bee/new-image-digest.txt").read_text().strip(),
                                 "new_image_digest_ref=" + ROLLBACK)

    def test_existing_same_commit_tag_rejects_other_image_no_proof_or_changed_info(self):
        self.assertEqual(self.run_case("success").returncode, 0)
        for case, prior, error in (
                ("other_image", None, "CORE_EXISTING_TAG_WITHOUT_MATCHING_BUILD_RECEIPT"),
                ("success", "", "CORE_EXISTING_TAG_WITHOUT_MATCHING_BUILD_RECEIPT"),
                ("wrong_build_info", None, "CORE_BUILD_INFO_MISMATCH"),
                ("wrong_label", None, "CORE_IMAGE_LABEL_MISMATCH"),
                ("wrong_version", None, "CORE_IMAGE_VERSION_MISMATCH")):
            with self.subTest(case=case):
                (self.root / "calls").unlink()
                result = self.run_case(case, prior=prior)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stdout)
                self.assertFalse(any(c.startswith(("docker build ", "docker push ")) for c in self.calls))
                self.assertFalse((self.root / "dist/bee/new-image-digest.txt").exists())

    def test_foreign_tag_appearing_after_archive_is_not_replaced(self):
        def insert_other_image(env):
            (self.root / "registered").write_text(DIGEST)
            env["CASE"] = "other_image"

        result = self.run_case("success", between_phases=insert_other_image)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CORE_REMOTE_IMAGE_MISMATCH", result.stdout)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_workspace_receipt_changed_after_controller_archive_fails_before_push(self):
        def replace_receipt(env):
            (self.root / "dist/bee/prepush-receipt.txt").write_text("other")

        result = self.run_case("success", between_phases=replace_receipt)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CORE_ARCHIVED_RECEIPT_MISMATCH", result.stdout)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))


if __name__ == "__main__":
    unittest.main()
