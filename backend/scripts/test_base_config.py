import ast
import json
import pathlib
import shlex
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
CHECK = ROOT / "scripts/check-base-config.py"
FLAGS = {"operation_receipts": True, "operation_receipt_uploads": True}
OUTPUTS = ("ops-core", "ops-core.sha256", "build-info.txt", "config.json", "config.json.sha256")


def enrolled_profile(count):
    scopes = [dict(brand_id="fixture-{}".format(i), application_id="fixture-app") for i in range(count)]
    workspaces = [dict(scope, module_id="P4", verifier_ref="fixture-ref-{}".format(i))
                  for i, scope in enumerate(scopes)]
    return dict(FLAGS, portable_review_sessions=True, released_review_scopes=scopes[:2],
                portable_review_closure_scopes=scopes,
                shared_workload=dict(service_id="fixture-service", verifier_ref="fixture-ref",
                                     signing_key_ref="fixture-sign", review_pilots=scopes,
                                     workspace_scopes=workspaces))


class BaseConfigTest(unittest.TestCase):
    def run_raw(self, data):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "fixture.json"
            path.write_text(data, encoding="utf-8")
            return subprocess.run([sys.executable, str(CHECK), str(path)], stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, universal_newlines=True)

    def run_profile(self, value):
        return self.run_raw(json.dumps(value))

    def assert_rejected(self, config):
        result = self.run_profile(config)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        self.assertNotIn("fixture", result.stdout + result.stderr)

    def test_receipts_required_and_upload_explicit(self):
        for field in FLAGS:
            self.assert_rejected({key: True for key in FLAGS if key != field})
            for value in (False, 1, None, "true"):
                self.assert_rejected({**FLAGS, field: value})

    def test_valid_flags_never_echo_other_values(self):
        config = dict(FLAGS, database_dsn="fixture-must-not-be-disclosed", employee_device_bindings=True)
        result = self.run_profile(config)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "operation_receipts=true\noperation_receipt_uploads=true\n")
        self.assertEqual(result.stderr, "")

    def test_disabled_integrations_only(self):
        config = dict(FLAGS, shared_workload=None, portable_review_sessions=False,
                      released_review_scopes=[], portable_review_closure_scopes=None)
        self.assertEqual(self.run_profile(config).returncode, 0)
        for field in ("shared_workload", "task_dashboard", "historical_review_access",
                      "platform_validation", "fixture_image_brand_id", "fixture_rule_operators"):
            for value in ({}, [], {"service_id": "fixture-private"}, "fixture-private"):
                self.assert_rejected({**FLAGS, field: value})
        for value in (True, 1, None, "false"):
            self.assert_rejected(dict(FLAGS, portable_review_sessions=value))

    def test_scope_lists_are_never_packaged(self):
        scope = {"brand_id": "fixture-private", "application_id": "fixture-app"}
        for field in ("released_review_scopes", "portable_review_closure_scopes", "review_acceptance_tasks"):
            for value in ([scope], [scope, scope], {"items": [scope]}, [{}], "fixture", False):
                self.assert_rejected({**FLAGS, field: value})

    def test_enrollments_are_not_a_base_image_even_when_complete_or_reordered(self):
        for count in (2, 5, 6):
            config = enrolled_profile(count)
            self.assert_rejected(config)
            for key in ("review_pilots", "workspace_scopes"):
                rows = config["shared_workload"][key]
                rows.reverse()
                self.assert_rejected(config)
                rows.append(dict(rows[0]))
                self.assert_rejected(config)
                rows.pop()

    def test_partial_or_altered_workload_refused_without_other_switches(self):
        for key, item in enrolled_profile(2)["shared_workload"].items():
            self.assert_rejected(dict(FLAGS, shared_workload={key: item}))
        for module in ("P1", "P2", "P3", "P4"):
            row = dict(brand_id="fixture", module_id=module, verifier_ref="fixture")
            self.assert_rejected(dict(FLAGS, shared_workload={"workspace_scopes": [row]}))

    def test_public_provider_bindings(self):
        config = json.loads((ROOT / "config/bee-sit.fragment.example.json").read_text(encoding="utf-8"))
        config.update(FLAGS)
        config["secret_provider"]["bindings"]["notify"] = "OPS_CORE_TASK_NOTIFICATION_APP_SECRET"
        self.assertEqual(self.run_profile(config).returncode, 0)

    def test_registered_platform_roles_cannot_be_extended_or_aliased(self):
        base = {"base": "OPS_CORE_SIGNING_KEY_V1"}
        for name in ("OPS_CORE_SHARED_TASK_KEY_V1", "OPS_CORE_TASK_WORKSPACE_FIXTURE_SECRET_SHA256",
                     "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256", "OPS_CORE_P4_FIXTURE_WORKSPACE_SECRET_SHA256",
                     "OPS_CORE_SIGNING_KEY_V1", "fixture-value", {"fixture-private": True}):
            provider = {"type": "bee-env", "bindings": dict(base, alias=name)}
            self.assert_rejected(dict(FLAGS, secret_provider=provider))
        for provider in ([], {"type": "file", "bindings": {}}, {"type": "bee-env", "bindings": []}):
            self.assert_rejected(dict(FLAGS, secret_provider=provider))

    def test_duplicate_or_case_variant_keys_cannot_shadow_an_integration(self):
        raw = json.dumps(FLAGS)[:-1] + ', "shared_workload": {"service_id":"fixture"}, "shared_workload": null}'
        result = self.run_raw(raw)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("fixture", result.stdout + result.stderr)
        self.assert_rejected(dict(FLAGS, SHARED_WORKLOAD={"service_id": "fixture"}, shared_workload=None))

    def test_python36_syntax(self):
        source = CHECK.read_text(encoding="utf-8")
        if sys.version_info >= (3, 8):
            ast.parse(source, feature_version=(3, 6))
        else:
            ast.parse(source)


class PublicImageTest(unittest.TestCase):
    def test_both_build_entrypoints_use_base_binary_and_no_release_bundle(self):
        build = (ROOT / "scripts/build-bee.sh").read_text(encoding="utf-8")
        self.assertIn('exec bash "$(dirname "${BASH_SOURCE[0]}")/build-base-bee.sh"', build)
        base = (ROOT / "scripts/build-base-bee.sh").read_text(encoding="utf-8")
        self.assertIn("-tags timetzdata,baseplatform", base)
        self.assertIn("python3 scripts/check-base-config.py", base)
        for script in (base, build):
            self.assertNotIn("./cmd/rebuild-toolkit", script)
        dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        self.assertEqual(dockerfile, (ROOT / "Dockerfile.base").read_text(encoding="utf-8"))
        self.assertEqual(dockerfile.count("FROM "), 1)
        self.assertIn("build_tags=timetzdata,baseplatform", dockerfile)
        self.assertIn("USER 700:700", dockerfile)
        self.assertIn("test ! -e /opt/ops-core-release", dockerfile)
        self.assertIn("sha256sum -c /usr/share/ops-core/build/ops-core.sha256", dockerfile)
        self.assertIn("sha256sum -c /usr/share/ops-core/build/config.json.sha256", dockerfile)
        self.assertIn("org.opencontainers.image.revision=", dockerfile)
        self.assertIn("org.opencontainers.image.source=", dockerfile)
        copied = []
        for line in dockerfile.splitlines():
            tokens = shlex.split(line) if line.upper().startswith(("COPY ", "ADD ")) else []
            if tokens:
                self.assertEqual(tokens[0], "COPY")
                copied.extend(t for t in tokens[1:-1] if not t.startswith("--"))
        self.assertCountEqual(copied, ["dist/bee/" + name for name in OUTPUTS])

    def test_exact_context_even_with_stale_build_outputs(self):
        expected = ["**", "!dist/", "dist/**", "!dist/bee/", "dist/bee/**"]
        expected.extend("!dist/bee/" + name for name in OUTPUTS)
        for name in (".dockerignore", "Dockerfile.base.dockerignore"):
            rules = (ROOT / name).read_text(encoding="utf-8").splitlines()
            self.assertEqual([rule for rule in rules if rule and not rule.startswith("#")], expected)
        local = (ROOT / "Dockerfile.local.dockerignore").read_text(encoding="utf-8").splitlines()
        self.assertEqual(local, ["**", "!config/", "config/**", "!config/local-container.example.json",
                                 "!dist/", "dist/**", "!dist/v2-local/", "dist/v2-local/**", "!dist/v2-local/ops-core"])
