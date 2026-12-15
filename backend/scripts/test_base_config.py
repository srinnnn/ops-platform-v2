import ast
import copy
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

CHECK = pathlib.Path(__file__).with_name("check-base-config.py")


def af_hco_profile():
    # Synthetic configuration shape only: no company configuration or secret values.
    scopes = [
        {"brand_id": "e4df136a99874a164cf5910e8f8921c9", "application_id": "p4-anf-hco-review"},
        {"brand_id": "ac21743329a6a4f80f7be4438c19c5ef", "application_id": "p4-anf-hco-review"},
    ]
    return {
        "operation_receipts": True, "operation_receipt_uploads": True,
        "portable_review_sessions": True,
        "released_review_scopes": copy.deepcopy(scopes),
        "portable_review_closure_scopes": copy.deepcopy(scopes),
        "shared_workload": {
            "service_id": "ops-business-shared-sit", "verifier_ref": "bee-biore-verifier-v1",
            "signing_key_ref": "bee-biore-task-v1", "review_pilots": copy.deepcopy(scopes),
            "workspace_scopes": [dict(scopes[0], module_id="P4", verifier_ref="bee-pilot-anf"),
                                 dict(scopes[1], module_id="P4", verifier_ref="bee-pilot-hco")],
        },
        "secret_provider": {"type": "bee-env", "bindings": {
            "bee-biore-task-v1": "OPS_CORE_SHARED_TASK_KEY_V1",
            "bee-biore-verifier-v1": "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
            "bee-pilot-anf": "OPS_CORE_TASK_WORKSPACE_ANF_SECRET_SHA256",
            "bee-pilot-hco": "OPS_CORE_TASK_WORKSPACE_HCO_SECRET_SHA256",
            "base-key": "OPS_CORE_SIGNING_KEY_V1",
        }},
    }


def enrolled_profile():
    config = af_hco_profile()
    for brand, app, ref, env in (
        ("b3fcfcc319ba669fae2a92780cc62601", "p4-bape-price-verification", "bee-bape-workspace", "OPS_CORE_TASK_WORKSPACE_BAPE_SECRET_SHA256"),
        ("842552234f8c9496f6c55ba2359ae221", "p4-rapido-review", "bee-rapido-workspace", "OPS_CORE_TASK_WORKSPACE_RAPIDO_SECRET_SHA256"),
        ("44fb5b8cf9f4700a8ca57bd06605377e", "p4-columbia-review", "bee-columbia-workspace", "OPS_CORE_TASK_WORKSPACE_COLUMBIA_SECRET_SHA256"),
    ):
        scope = {"brand_id": brand, "application_id": app}
        config["shared_workload"]["review_pilots"].append(dict(scope))
        config["shared_workload"]["workspace_scopes"].append(dict(scope, module_id="P4", verifier_ref=ref))
        config["portable_review_closure_scopes"].append(dict(scope))
        config["secret_provider"]["bindings"][ref] = env
    return config


class BaseConfigTest(unittest.TestCase):
    def run_profile(self, value):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "fixture.json"
            path.write_text(json.dumps(value), encoding="utf-8")
            return subprocess.run(
                [sys.executable, str(CHECK), str(path)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True,
            )

    def test_rituals_only_as_exact_sixth_workspace(self):
        config = enrolled_profile()
        ref = "bee-rituals-workspace"
        bindings = config["secret_provider"]["bindings"]
        bindings[ref] = "OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256"
        self.assertNotEqual(self.run_profile(config).returncode, 0)
        scope = dict(brand_id="6fda585d42e1e842fcdc26a34888c3be", application_id="rituals-price-audit")
        workload = config["shared_workload"]
        workload["review_pilots"].append(dict(scope))
        workload["workspace_scopes"].append(dict(scope, module_id="P4", verifier_ref=ref))
        config["portable_review_closure_scopes"].append(dict(scope))
        self.assertEqual(self.run_profile(config).returncode, 0)
        for rows in (workload["review_pilots"], workload["workspace_scopes"],
                     config["portable_review_closure_scopes"], config["released_review_scopes"]):
            rows.append(dict(scope))
            self.assertNotEqual(self.run_profile(config).returncode, 0)
            rows.pop()
            rows.reverse()
            if len(rows) == 6:
                self.assertNotEqual(self.run_profile(config).returncode, 0)
            rows.reverse()
        bindings[ref] = "OPS_CORE_TASK_WORKSPACE_BAPE_SECRET_SHA256"
        self.assertNotEqual(self.run_profile(config).returncode, 0)
        del bindings[ref]
        self.assertNotEqual(self.run_profile(config).returncode, 0)

    def test_receipts_required_and_upload_explicit(self):
        for value in ({}, {"operation_receipts": False}, {"operation_receipts": True},
                      {"operation_receipts": True, "operation_receipt_uploads": False},
                      {"operation_receipts": True, "operation_receipt_uploads": "true"}):
            with self.subTest(value=value):
                self.assertNotEqual(self.run_profile(value).returncode, 0)

    def test_valid_flags_never_echo_other_values(self):
        result = self.run_profile({"operation_receipts": True, "operation_receipt_uploads": True,
                                   "database_dsn": "fixture-must-not-be-disclosed"})
        self.assertEqual(result.returncode, 0)
        self.assertNotIn("fixture-must-not-be-disclosed", result.stdout + result.stderr)
        self.assertIn("operation_receipt_uploads=true", result.stdout)

    def test_base_profile_rejects_historical_service_configuration(self):
        flags = {"operation_receipts": True, "operation_receipt_uploads": True}
        for field, value in (
            ("shared_workload", {"service_id": "fixture-not-to-be-disclosed"}),
            ("portable_review_sessions", True),
            ("portable_review_closure_scopes", [{"application_id": "fixture"}]),
            ("task_dashboard", {"p1": {"url": "https://fixture.invalid"}}),
            ("anta_image_brand_id", "fixture"),
        ):
            with self.subTest(field=field):
                result = self.run_profile({**flags, field: value})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("disable historical Functions", result.stderr)
                self.assertNotIn("fixture", result.stdout + result.stderr)
        self.assertEqual(self.run_profile({**flags, "shared_workload": None, "portable_review_sessions": False}).returncode, 0)

    def assert_rejected(self, config):
        result = self.run_profile(config)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        return result

    def test_exact_af_hco_profile_and_reordered_scopes(self):
        config = af_hco_profile()
        self.assertEqual(self.run_profile(config).returncode, 0)
        for rows in (config["released_review_scopes"], config["portable_review_closure_scopes"],
                     config["shared_workload"]["review_pilots"], config["shared_workload"]["workspace_scopes"]):
            rows.reverse()
        self.assertEqual(self.run_profile(config).returncode, 0)

    def test_every_scope_list_must_be_exact_and_duplicate_free(self):
        for field in ("released_review_scopes", "portable_review_closure_scopes", "review_pilots", "workspace_scopes"):
            for mutation in ("missing", "duplicate", "third-brand", "wrong-app", "extra-field", "wrong-type"):
                with self.subTest(field=field, mutation=mutation):
                    config = af_hco_profile()
                    parent = config["shared_workload"] if field in ("review_pilots", "workspace_scopes") else config
                    if mutation == "missing": del parent[field]
                    elif mutation == "duplicate": parent[field][1] = copy.deepcopy(parent[field][0])
                    elif mutation == "third-brand": parent[field].append(dict(parent[field][0], brand_id="other-brand"))
                    elif mutation == "wrong-app": parent[field][0]["application_id"] = "p4-bape-price-verification"
                    elif mutation == "extra-field": parent[field][0]["report"] = "unexpected"
                    else: parent[field] = {"items": parent[field]}
                    self.assert_rejected(config)

    def test_portable_and_both_receipt_flags_are_strict_booleans(self):
        for field in ("portable_review_sessions", "operation_receipts", "operation_receipt_uploads"):
            for value in (None, False, "true", 1):
                with self.subTest(field=field, value=value):
                    config = af_hco_profile()
                    config[field] = value
                    self.assert_rejected(config)

    def test_workload_identity_and_verifiers_cannot_change(self):
        for field in ("service_id", "verifier_ref", "signing_key_ref"):
            with self.subTest(field=field):
                config = af_hco_profile()
                config["shared_workload"][field] = "synthetic-other"
                self.assert_rejected(config)
        for index in (0, 1):
            config = af_hco_profile()
            config["shared_workload"]["workspace_scopes"][index]["verifier_ref"] = "synthetic-other"
            self.assert_rejected(config)

    def test_old_business_and_legacy_workspace_stay_closed(self):
        for field, value in (("task_dashboard", {"p4": {}}), ("anta_image_brand_id", "other-brand")):
            config = af_hco_profile()
            config[field] = value
            self.assert_rejected(config)
        for field in ("workspace_verifier_ref", "rapido_collection"):
            config = af_hco_profile()
            config["shared_workload"][field] = "synthetic-legacy"
            self.assert_rejected(config)
        for module in ("P1", "P2", "P3"):
            config = af_hco_profile()
            config["shared_workload"]["workspace_scopes"][0]["module_id"] = module
            self.assert_rejected(config)
        for brand in ("BAPE", "BIORE"):
            config = af_hco_profile()
            config["shared_workload"]["review_pilots"][0]["brand_id"] = brand
            self.assert_rejected(config)

    def test_reference_bindings_only_reuse_the_registered_four(self):
        for ref in ("bee-biore-task-v1", "bee-biore-verifier-v1", "bee-pilot-anf", "bee-pilot-hco"):
            for mutation in ("missing", "wrong", "alias"):
                with self.subTest(ref=ref, mutation=mutation):
                    config = af_hco_profile()
                    bindings = config["secret_provider"]["bindings"]
                    if mutation == "missing": del bindings[ref]
                    elif mutation == "wrong": bindings[ref] = "OPS_CORE_OTHER_SECRET"
                    else: bindings["alias"] = bindings[ref]
                    self.assert_rejected(config)
        for name in ("OPS_CORE_TASK_WORKSPACE_BAPE_SECRET_SHA256", "OPS_CORE_TASK_WORKSPACE_BIORE_P1_SECRET_SHA256",
                     "OPS_CORE_P4_BIORE_WORKSPACE_SECRET_SHA256", "OPS_CORE_SHARED_TASK_KEY_V2"):
            config = af_hco_profile()
            config["secret_provider"]["bindings"]["other"] = name
            self.assert_rejected(config)
        for provider in (None, [], {"type": "file", "bindings": {}}, {"type": "bee-env", "bindings": []}):
            config = af_hco_profile()
            config["secret_provider"] = provider
            self.assert_rejected(config)

    def test_incomplete_or_malformed_review_config_never_discloses_values(self):
        for value in (True, [], "synthetic-private-value", {"service_id": "synthetic-private-value"}):
            config = af_hco_profile()
            config["shared_workload"] = value
            result = self.assert_rejected(config)
            self.assertNotIn("synthetic-private-value", result.stdout + result.stderr)
        config = af_hco_profile()
        config["secret_provider"]["bindings"]["extra"] = {"synthetic-private-value": True}
        self.assert_rejected(config)
        config = {"operation_receipts": True, "operation_receipt_uploads": True,
                  "released_review_scopes": [{"brand_id": "synthetic-private-value"}]}
        self.assert_rejected(config)

    def test_python36_syntax(self):
        source = CHECK.read_text(encoding="utf-8")
        if sys.version_info >= (3, 8):
            ast.parse(source, feature_version=(3, 6))
        else:
            ast.parse(source)


    def test_approved_enrolled_profile_preserves_af_release_table(self):
        config = enrolled_profile()
        result = self.run_profile(config)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "operation_receipts=true\noperation_receipt_uploads=true\n")
        self.assertEqual(config["released_review_scopes"], af_hco_profile()["released_review_scopes"])

    def test_enrolled_scope_lists_reject_partial_extra_and_changed_af(self):
        for field in ("review_pilots", "workspace_scopes", "portable_review_closure_scopes", "released_review_scopes"):
            for mutation in ("missing", "duplicate", "sixth", "changed-af", "wrong-app", "extra-field", "wrong-type"):
                with self.subTest(field=field, mutation=mutation):
                    config = enrolled_profile()
                    parent = config["shared_workload"] if field in ("review_pilots", "workspace_scopes") else config
                    rows = parent[field]
                    if mutation == "missing": rows.pop()
                    elif mutation == "duplicate": rows[-1] = dict(rows[0])
                    elif mutation == "sixth": rows.append(dict(rows[0], brand_id="sixth-brand"))
                    elif mutation == "changed-af": rows[0]["brand_id"] = "changed-af"
                    elif mutation == "wrong-app": rows[-1]["application_id"] = "p4-rituals-review"
                    elif mutation == "extra-field": rows[-1]["extra"] = True
                    else: parent[field] = {"items": rows}
                    self.assert_rejected(config)
        for module in ("P1", "P2", "P3"):
            config = enrolled_profile()
            config["shared_workload"]["workspace_scopes"][2]["module_id"] = module
            self.assert_rejected(config)

    def test_enrolled_refs_remain_exact_and_cannot_leak_into_af_only(self):
        for ref in ("bee-bape-workspace", "bee-rapido-workspace", "bee-columbia-workspace"):
            for mutation in ("missing", "wrong", "alias", "wrong-af", "af-only"):
                with self.subTest(ref=ref, mutation=mutation):
                    config = enrolled_profile()
                    bindings = config["secret_provider"]["bindings"]
                    if mutation == "missing": del bindings[ref]
                    elif mutation == "wrong": bindings[ref] = "OPS_CORE_OTHER_SECRET"
                    elif mutation == "alias": bindings["alias"] = bindings[ref]
                    elif mutation == "wrong-af": bindings["bee-pilot-anf"] = bindings[ref]
                    else:
                        config = af_hco_profile()
                        config["secret_provider"]["bindings"][ref] = "OPS_CORE_OTHER_SECRET"
                    self.assert_rejected(config)

    def test_enrolled_never_enables_other_business_configuration(self):
        for field, value in (("task_dashboard", {"p1": {}}), ("anta_image_brand_id", "other")):
            config = enrolled_profile()
            config[field] = value
            self.assert_rejected(config)
        for field in ("workspace_verifier_ref", "rapido_collection"):
            config = enrolled_profile()
            config["shared_workload"][field] = "legacy"
            self.assert_rejected(config)
        for env in ("OPS_CORE_TASK_WORKSPACE_BIORE_P1_SECRET_SHA256", "OPS_CORE_P4_BIORE_WORKSPACE_SECRET_SHA256", "OPS_CORE_SHARED_TASK_KEY_V2"):
            config = enrolled_profile()
            config["secret_provider"]["bindings"]["other"] = env
            self.assert_rejected(config)
