"""Acceptance tests for REQ-20261225-02: reuse OPS_CORE_SIT_PORTAL_HOST across backend core."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
CORE_DIR = BACKEND_DIR / "internal" / "core"

FORBIDDEN_SIT_HOST = "rscsiyu-sit.baozun.com"

FILES_REQUIRING_HELPER = (
    "employee_device_bindings.go",
    "platform_validation.go",
    "review_acceptance.go",
    "review_source_receipt.go",
)

GO_ACCEPTANCE_TEST_SOURCE = r'''package core

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func TestAcceptanceREQ2026122502EmployeeDeviceBindingsOriginEnv(t *testing.T) {
	baseCfg := func(origin string) Config {
		return Config{
			Mode:                   "production",
			PublicOrigin:           origin,
			HA:                     &HAConfig{DeploymentEnvironment: "sit"},
			OperationReceipts:      true,
			EmployeeDeviceBindings: true,
		}
	}

	t.Run("validate-unset-env-fails-closed", func(t *testing.T) {
		t.Setenv(sitPortalHostEnv, "")
		for _, origin := range []string{"", "https://", "https://portal.example.invalid"} {
			err := baseCfg(origin).validateEmployeeDeviceBindings()
			if err == nil || err.Error() != "EMPLOYEE_DEVICE_CONFIGURATION_INVALID" {
				t.Fatalf("origin=%q expected EMPLOYEE_DEVICE_CONFIGURATION_INVALID, got %v", origin, err)
			}
		}
	})

	t.Run("validate-invalid-env-fails-closed", func(t *testing.T) {
		for _, raw := range []string{"https://portal.example.invalid", "portal.example.invalid:443", " portal.example.invalid"} {
			t.Setenv(sitPortalHostEnv, raw)
			err := baseCfg("https://portal.example.invalid").validateEmployeeDeviceBindings()
			if err == nil || err.Error() != "EMPLOYEE_DEVICE_CONFIGURATION_INVALID" {
				t.Fatalf("env=%q expected EMPLOYEE_DEVICE_CONFIGURATION_INVALID, got %v", raw, err)
			}
		}
	})

	t.Run("validate-mismatch-and-match", func(t *testing.T) {
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		if err := baseCfg("https://other.example.invalid").validateEmployeeDeviceBindings(); err == nil || err.Error() != "EMPLOYEE_DEVICE_CONFIGURATION_INVALID" {
			t.Fatalf("mismatched origin expected EMPLOYEE_DEVICE_CONFIGURATION_INVALID, got %v", err)
		}
		if err := baseCfg("https://portal.example.invalid").validateEmployeeDeviceBindings(); err != nil {
			t.Fatalf("matching origin rejected: %v", err)
		}
	})

	t.Run("redeem-returns-env-origin", func(t *testing.T) {
		f := employeeDeviceFixture(t)
		proof := portableTestProof(t)
		f.approve(t, proof)
		out := f.redeem(t, "", proof)
		if out["origin"] != f.config.PublicOrigin {
			t.Fatalf("redeem origin=%v want %q", out["origin"], f.config.PublicOrigin)
		}
	})

	t.Run("redeem-fails-closed-when-env-cleared", func(t *testing.T) {
		f := employeeDeviceFixture(t)
		proof := portableTestProof(t)
		f.approve(t, proof)
		t.Setenv(sitPortalHostEnv, "")
		resp := f.send(t, http.MethodPost, "/api/core/v1/device-bindings/redeem", map[string]any{
			"code_verifier":   proof,
			"runtime_version": "1.0.0",
		}, false, "", "", "")
		if resp.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 when SIT portal host env cleared, got %d body=%s", resp.Code, resp.Body.String())
		}
		var payload map[string]any
		if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		errObj, _ := payload["error"].(map[string]any)
		if errObj["code"] != "EMPLOYEE_DEVICE_BINDINGS_NOT_AVAILABLE" {
			t.Fatalf("expected EMPLOYEE_DEVICE_BINDINGS_NOT_AVAILABLE, got %v", payload)
		}
	})
}

func TestAcceptanceREQ2026122502PlatformValidationOriginEnv(t *testing.T) {
	baseCfg := func(origin string) Config {
		return Config{
			Mode:               "production",
			PublicOrigin:       origin,
			HA:                 &HAConfig{DeploymentEnvironment: "sit"},
			OperationReceipts:  true,
			PlatformValidation: &PlatformValidationConfig{BrandID: "isolated", EmployeeID: "owner"},
		}
	}

	t.Run("unset-env-fails-closed", func(t *testing.T) {
		t.Setenv(sitPortalHostEnv, "")
		for _, origin := range []string{"", "https://", "https://portal.example.invalid"} {
			err := baseCfg(origin).validatePlatformValidation()
			if err == nil || err.Error() != "PLATFORM_VALIDATION_CONFIGURATION_INVALID" {
				t.Fatalf("origin=%q expected PLATFORM_VALIDATION_CONFIGURATION_INVALID, got %v", origin, err)
			}
		}
	})

	t.Run("invalid-env-fails-closed", func(t *testing.T) {
		t.Setenv(sitPortalHostEnv, "https://portal.example.invalid")
		err := baseCfg("https://portal.example.invalid").validatePlatformValidation()
		if err == nil || err.Error() != "PLATFORM_VALIDATION_CONFIGURATION_INVALID" {
			t.Fatalf("expected PLATFORM_VALIDATION_CONFIGURATION_INVALID, got %v", err)
		}
	})

	t.Run("mismatch-and-match", func(t *testing.T) {
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		if err := baseCfg("https://other.example.invalid").validatePlatformValidation(); err == nil || err.Error() != "PLATFORM_VALIDATION_CONFIGURATION_INVALID" {
			t.Fatalf("mismatched origin expected PLATFORM_VALIDATION_CONFIGURATION_INVALID, got %v", err)
		}
		if err := baseCfg("https://portal.example.invalid").validatePlatformValidation(); err != nil {
			t.Fatalf("matching origin rejected: %v", err)
		}
	})
}

func TestAcceptanceREQ2026122502ReviewAcceptanceAndSourceReceiptOriginEnv(t *testing.T) {
	primary := reviewProfiles["primary"]
	baseCfg := func(origin string) Config {
		return Config{
			Mode:                   "production",
			PublicOrigin:           origin,
			HA:                     &HAConfig{DeploymentEnvironment: "sit"},
			PortableReviewSessions: true,
			ReleasedReviewScopes:   []ReviewPilotScope{{BrandID: primary.BrandID, ApplicationID: primary.ApplicationID}},
			ReviewAcceptanceTasks: []ReviewAcceptanceTask{{
				TaskID:         "acceptance-env-task",
				ExecutionID:    "acceptance-env-exec",
				EmployeeID:     "user",
				BrandID:        primary.BrandID,
				StandardSHA256: textHash("synthetic-acceptance-workbook"),
				ExpiresAt:      now().Add(time.Hour),
			}},
		}
	}

	t.Run("review-acceptance-unset-invalid-mismatch-match", func(t *testing.T) {
		t.Setenv(sitPortalHostEnv, "")
		if err := baseCfg("https://portal.example.invalid").validateReviewAcceptance(); err == nil || err.Error() != "INVALID_REVIEW_ACCEPTANCE_CONFIGURATION" {
			t.Fatalf("unset env expected INVALID_REVIEW_ACCEPTANCE_CONFIGURATION, got %v", err)
		}
		t.Setenv(sitPortalHostEnv, "https://portal.example.invalid")
		if err := baseCfg("https://portal.example.invalid").validateReviewAcceptance(); err == nil || err.Error() != "INVALID_REVIEW_ACCEPTANCE_CONFIGURATION" {
			t.Fatalf("invalid env expected INVALID_REVIEW_ACCEPTANCE_CONFIGURATION, got %v", err)
		}
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		if err := baseCfg("https://other.example.invalid").validateReviewAcceptance(); err == nil || err.Error() != "INVALID_REVIEW_ACCEPTANCE_CONFIGURATION" {
			t.Fatalf("mismatched origin expected INVALID_REVIEW_ACCEPTANCE_CONFIGURATION, got %v", err)
		}
		if err := baseCfg("https://portal.example.invalid").validateReviewAcceptance(); err != nil {
			t.Fatalf("matching origin rejected: %v", err)
		}
	})

	t.Run("review-source-receipt-required-follows-env", func(t *testing.T) {
		a := testApp(t)
		a.Config.HA = &HAConfig{DeploymentEnvironment: "sit"}
		g := reviewSessionGrant{ApplicationID: primary.ApplicationID, BrandID: primary.BrandID}

		t.Setenv(sitPortalHostEnv, "")
		a.Config.PublicOrigin = "https://portal.example.invalid"
		if a.reviewSourceReceiptRequired(g) {
			t.Fatal("must be false when OPS_CORE_SIT_PORTAL_HOST is unset")
		}
		a.Config.PublicOrigin = "https://"
		if a.reviewSourceReceiptRequired(g) {
			t.Fatal("must be false for empty https:// origin when env unset")
		}

		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		a.Config.PublicOrigin = "https://other.example.invalid"
		if a.reviewSourceReceiptRequired(g) {
			t.Fatal("must be false when PublicOrigin mismatches env host")
		}

		a.Config.PublicOrigin = "https://portal.example.invalid"
		if !a.reviewSourceReceiptRequired(g) {
			t.Fatal("must be true when PublicOrigin matches OPS_CORE_SIT_PORTAL_HOST in SIT")
		}
	})
}
'''


def resolve_go_executable() -> str:
    env_go = os.environ.get("GO_EXE", "").strip()
    if env_go and Path(env_go).is_file():
        return env_go
    found = shutil.which("go")
    if found:
        return found
    toolchain_root = Path.home() / "go" / "pkg" / "mod" / "golang.org"
    if toolchain_root.is_dir():
        candidates = sorted(
            toolchain_root.glob("toolchain*/bin/go*"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        for cand in candidates:
            if cand.is_file() and cand.name in ("go", "go.exe"):
                return str(cand)
    raise AssertionError("Unable to locate Go executable (neither `go` in PATH nor GO_EXE)")


class TestREQ2026122502CoreSITOriginEnv(unittest.TestCase):
    def test_no_hardcoded_sit_portal_host_in_backend(self) -> None:
        violations: list[str] = []
        for path in sorted(BACKEND_DIR.rglob("*")):
            if not path.is_file() or path.suffix not in (".go", ".md"):
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
            if FORBIDDEN_SIT_HOST in text:
                violations.append(path.relative_to(REPO_ROOT).as_posix())
        self.assertEqual(
            violations,
            [],
            f"Hardcoded SIT portal host {FORBIDDEN_SIT_HOST!r} still found in backend: {violations}",
        )

        for filename in FILES_REQUIRING_HELPER:
            content = (CORE_DIR / filename).read_text(encoding="utf-8")
            self.assertIn(
                "isSITPortalOrigin",
                content,
                f"Expected {filename} to validate SIT portal origin via isSITPortalOrigin",
            )

        self.assertNotIn(
            "employeeDeviceOrigin",
            (CORE_DIR / "employee_device_bindings.go").read_text(encoding="utf-8"),
        )
        self.assertNotIn(
            "reviewAcceptanceOrigin",
            (CORE_DIR / "review_acceptance.go").read_text(encoding="utf-8"),
        )
        doc_text = (BACKEND_DIR / "docs" / "PLATFORM_VALIDATION.md").read_text(encoding="utf-8")
        self.assertIn("OPS_CORE_SIT_PORTAL_HOST", doc_text)

    def test_go_behavioral_acceptance_default_and_baseplatform(self) -> None:
        go_exe = resolve_go_executable()
        with tempfile.TemporaryDirectory(prefix="req2026122502-") as tmp:
            backend_copy = Path(tmp) / "backend"
            shutil.copytree(
                BACKEND_DIR,
                backend_copy,
                ignore=shutil.ignore_patterns("dist", ".git"),
            )
            test_file = backend_copy / "internal" / "core" / "req_20261225_02_acceptance_test.go"
            test_file.write_text(GO_ACCEPTANCE_TEST_SOURCE, encoding="utf-8")

            env = os.environ.copy()
            env.setdefault("GOWORK", "off")
            if env.get("GOTOOLCHAIN", "") == "":
                env["GOTOOLCHAIN"] = "local"

            for mode_name, extra_args in (
                ("default", []),
                ("baseplatform", ["-tags=baseplatform"]),
            ):
                cmd = [
                    go_exe,
                    "test",
                    "-mod=readonly",
                    *extra_args,
                    "-count=1",
                    "-v",
                    "-run",
                    "^TestAcceptanceREQ2026122502",
                    "./internal/core",
                ]
                proc = subprocess.run(
                    cmd,
                    cwd=backend_copy,
                    env=env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=300,
                )
                if proc.returncode != 0:
                    self.fail(
                        f"Go acceptance tests failed in {mode_name} mode (exit {proc.returncode}):\n"
                        f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                    )


if __name__ == "__main__":
    unittest.main()
