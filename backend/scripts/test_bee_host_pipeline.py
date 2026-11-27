"""Exercise the actual Jenkins packaging shell with offline Go/Docker fixtures.

No registry, Docker daemon, credentials or company GVM are accessed.
Real build-bee.sh is used; the real compilation/image checks are separate.
"""
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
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
        (self.root / "config/bee-sit.json").write_text(
            '{"source_version": "@CORE_SOURCE_SHA@"}\n', encoding="utf-8", newline="\n"
        )
        shutil.copyfile(ROOT / "scripts/build-bee.sh", self.root / "scripts/build-bee.sh")
        for name in ("go.mod", "go.sum"):
            (self.root / name).write_text("offline fixture\n")
        pipeline = (ROOT / "Jenkinsfile").read_text(encoding="utf-8")
        self.assertNotIn("docker rmi --force", pipeline)
        self.registry = re.search(r'^\s*HARBOR_ADDR\s*=\s*"([^"]+)"', pipeline, re.M).group(1)
        stage = pipeline.split("stage('打包&上传镜像')", 1)[1]
        # A nested Jenkins dir places its active durable-task files inside the clean checkout.
        self.assertNotRegex(stage.split("sh '''", 1)[0], r"\bdir\s*\(")
        shell = re.search(r"sh '''(.*?)'''", stage, re.S).group(1)
        shell = shell.replace("cd backend\n", "", 1)
        self.assertEqual(shell.count("source /service/software/gvm/gvm.sh"), 1)
        shell = shell.replace("source /service/software/gvm/gvm.sh", 'source "$FIXTURE_ROOT/gvm.sh"')
        (self.root / "pipeline.sh").write_text(shell, encoding="utf-8", newline="\n")
        (self.root / "gvm.sh").write_text('''set +e
[[ "$CASE" != source_failure ]] || return 1
gvm() { printf 'gvm %s\\n' "$*" >> "$FIXTURE_ROOT/calls"; [[ "$CASE" != gvm_failure ]]; }
''', encoding="utf-8", newline="\n")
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
  *) exit 98 ;;
esac
''')
        self.executable("docker", '''#!/usr/bin/env bash
set -eu
printf 'docker %s\\n' "$*" >> "$FIXTURE_ROOT/calls"
case "$1" in
  images) ;;
  build) [[ "$CASE" != package_failure ]] || exit 41 ;;
  image)
    if [[ "$4" = '{{.Id}}' ]]; then
      if [[ "$CASE" = readback_mismatch && -f "$FIXTURE_ROOT/pulled" ]]; then
        printf 'sha256:%064d\\n' 1
      else echo "$FIXTURE_IMAGE"; fi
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
    if [[ "$CASE" = wrong_pull_digest ]]; then printf 'Digest: sha256:%064d\\n' 3
    else printf 'Digest: %s\\n' "$FIXTURE_DIGEST"; fi
    ;;
  *) exit 99 ;;
esac
''')

    def executable(self, name, content):
        path = self.root / "bin" / name
        path.write_text(content, encoding="utf-8", newline="\n")
        path.chmod(0o755)

    def run_case(self, case, revision=SOURCE):
        env = dict(os.environ, FIXTURE_ROOT=self.root.as_posix(),
                   FIXTURE_SOURCE=revision, FIXTURE_IMAGE=IMAGE, FIXTURE_TARGET=TARGET,
                   FIXTURE_DIGEST=DIGEST, FIXTURE_ROLLBACK=ROLLBACK,
                   GIT_COMMIT=revision, GO_VERSION="go1.26", HARBOR_ADDR=self.registry,
                   PROJECT_NAME="rsc-1zu", APP_NAME="ops-core", DOCKER_NAME="Dockerfile", CASE=case)
        # Git Bash startup may prepend its own executables to PATH. Exported
        # functions keep all three external boundaries isolated in child Bash.
        cmd = 'export PATH=' + shlex.quote((self.root / "bin").as_posix()) + ':"$PATH"; '
        for name in ("git", "go", "docker"):
            cmd += name + '() { "$FIXTURE_ROOT/bin/' + name + '" "$@"; }; export -f ' + name + '; '
        cmd += 'bash pipeline.sh'
        result = subprocess.run([BASH, "-c", cmd], cwd=self.root, env=env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=15)
        calls = self.root / "calls"
        self.calls = calls.read_text().splitlines() if calls.exists() else []
        return result

    def test_success_compiles_before_packaging_then_pushes_and_reads_back(self):
        result = self.run_case("success")
        self.assertEqual(result.returncode, 0, result.stdout)
        compile_index = next(i for i, c in enumerate(self.calls) if c.startswith("go build "))
        package_index = next(i for i, c in enumerate(self.calls) if c.startswith("docker build "))
        self.assertLess(compile_index, package_index)
        self.assertTrue(self.calls[package_index].endswith(' -f Dockerfile ./'))
        self.assertFalse(any(c.startswith(('docker images ', 'docker rmi ')) for c in self.calls))
        digest_ref = TARGET.rsplit(':',1)[0] + '@sha256:' + format(2,'064x')
        self.assertEqual((self.root / "dist/bee/rollback-image.txt").read_text().strip(),
                         "rollback_image=" + digest_ref)
        self.assertIn("--build-arg CORE_SOURCE_SHA=" + SOURCE, self.calls[package_index])
        self.assertEqual(self.calls.count("docker push " + TARGET), 1)
        self.assertEqual(self.calls.count("docker pull " + TARGET), 2)
        self.assertEqual(self.calls.count("docker pull " + ROLLBACK), 1)
        self.assertLess(self.calls.index("docker push " + TARGET), self.calls.index("docker pull " + TARGET, self.calls.index("docker push " + TARGET)))
        self.assertIn("go mod verify", self.calls)
        self.assertIn("source_commit=" + SOURCE, (self.root / "dist/bee/build-info.txt").read_text())
        self.assertIn(SOURCE, (self.root / "dist/bee/config.json").read_text())
        self.assertNotIn("@CORE_SOURCE_SHA@", (self.root / "dist/bee/config.json").read_text())

    def test_missing_config_does_not_package_or_push_and_removes_stale_config(self):
        self.assertEqual(self.run_case("success").returncode, 0)
        (self.root / "config/bee-sit.json").unlink()
        (self.root / "calls").unlink()
        result = self.run_case("success")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertFalse((self.root / "dist/bee/config.json").exists())
        self.assertFalse(any(c.startswith(("docker build ", "docker push ")) for c in self.calls))

    def test_preparation_failures_do_not_package_or_push(self):
        for case in ("source_failure", "gvm_failure", "wrong_source", "mod_download", "wrong_go", "dirty", "mod_verify", "compile_failure"):
            with self.subTest(case=case):
                (self.root / "calls").unlink(missing_ok=True)
                result = self.run_case(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertFalse(any(c.startswith(("docker build ", "docker push ")) for c in self.calls))

    def test_packaging_or_version_failures_do_not_push(self):
        for case in ("package_failure", "version_failure", "wrong_version"):
            with self.subTest(case=case):
                (self.root / "calls").unlink(missing_ok=True)
                result = self.run_case(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_push_failure_stops_without_retry(self):
        result = self.run_case("push_failure")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.calls.count("docker push " + TARGET), 1)
        self.assertEqual(self.calls.count("docker pull " + TARGET), 1)

    def test_remote_readback_failure_or_mismatch_fails(self):
        for case in ("pull_failure", "readback_mismatch", "missing_digest", "invalid_digest", "multiple_digests",
                     "wrong_pull_digest", "rollback_pull_failure"):
            with self.subTest(case=case):
                (self.root / "calls").unlink(missing_ok=True)
                (self.root / "pulled").unlink(missing_ok=True)
                (self.root / "registered").unlink(missing_ok=True)
                result = self.run_case(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(self.calls.count("docker push " + TARGET), 1)
                self.assertEqual(self.calls.count("docker pull " + TARGET), 2)

    def test_existing_short_tag_is_not_overwritten_even_for_a_different_full_sha(self):
        self.assertEqual(self.run_case("success").returncode, 0)
        recorded = (self.root / "dist/bee/rollback-image.txt").read_bytes()
        # Jenkins archives the artifact in a build-specific location.
        archived = self.root / "archive-build-one.txt"
        archived.write_bytes(recorded)
        (self.root / "calls").unlink()
        collision = self.run_case("success", revision=SOURCE[:7] + "c" * 33)
        self.assertNotEqual(collision.returncode, 0, collision.stdout)
        self.assertIn("release tag already exists", collision.stdout)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))
        self.assertFalse((self.root / "dist/bee/rollback-image.txt").exists())
        self.assertEqual(archived.read_text().strip(), f"rollback_image={ROLLBACK}")

    def test_unknown_registry_state_fails_before_push(self):
        result = self.run_case("registry_unknown")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertFalse(any(c.startswith("docker push ") for c in self.calls))

    def test_missing_push_digest_fails_without_retry_or_archive(self):
        result = self.run_case("missing_push_digest")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.calls.count("docker push " + TARGET), 1)
        self.assertEqual(self.calls.count("docker pull " + TARGET), 1)
        self.assertFalse((self.root / "dist/bee/rollback-image.txt").exists())


if __name__ == "__main__":
    unittest.main()
