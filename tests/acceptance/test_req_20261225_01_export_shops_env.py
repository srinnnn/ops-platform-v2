"""Acceptance tests for REQ-20261225-01: extract hardcoded SIT addresses in export_shops.go to env vars."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
CORE_DIR = REPO_ROOT / "backend" / "internal" / "core"

FORBIDDEN_EXPORT_SHOPS_LITERALS = (
    "rscsiyu-sit.baozun.com",
    "10.90.2.10",
    "rsc-1zu-ops-p1-data.sit.svc.cluster.local",
)

REQUIRED_ENV_VARS = (
    "OPS_CORE_SIT_PORTAL_HOST",
    "OPS_CORE_SIT_PORTAL_GATEWAY",
    "OPS_CORE_SIT_EXPORT_FUNCTIONS_ORIGIN",
)

UPDATED_CORE_FILES_NO_CORPORATE_HOST = (
    "export_shops.go",
    "task_notification_cards.go",
    "task_notification_review.go",
    "browser_review_base_test.go",
    "task_notification_flow_test.go",
    "task_notification_review_test.go",
)

GO_ACCEPTANCE_TEST_SOURCE = r'''package core

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func clearSITExportEnv(t *testing.T) {
	t.Helper()
	t.Setenv(sitPortalHostEnv, "")
	t.Setenv(sitPortalGatewayEnv, "")
	t.Setenv(sitExportFunctionsOriginEnv, "")
}

func TestAcceptanceREQ2026122501LoadSITExportEndpointsValidation(t *testing.T) {
	empty := loadSITExportEndpoints(func(string) string { return "" })
	if empty.PortalHost != "" || empty.PortalGateway != "" || empty.FunctionsOrigin != "" {
		t.Fatalf("expected fail-closed empty endpoints when env unset, got %+v", empty)
	}

	validEnv := map[string]string{
		sitPortalHostEnv:            "portal.example.invalid",
		sitPortalGatewayEnv:         "127.0.0.1:8443",
		sitExportFunctionsOriginEnv: "https://functions.example.invalid:8443",
	}
	got := loadSITExportEndpoints(func(k string) string { return validEnv[k] })
	if got.PortalHost != "portal.example.invalid" ||
		got.PortalGateway != "127.0.0.1:8443" ||
		got.FunctionsOrigin != "https://functions.example.invalid:8443" {
		t.Fatalf("unexpected parsed endpoints: %+v", got)
	}

	// Verify IPv6 bracketed gateway and hostname gateway are also valid.
	for _, gw := range []string{"[::1]:8443", "gateway.example.invalid:443"} {
		parsed := loadSITExportEndpoints(func(k string) string {
			if k == sitPortalGatewayEnv {
				return gw
			}
			return ""
		})
		if parsed.PortalGateway != gw {
			t.Fatalf("expected valid gateway %q to be accepted, got %q", gw, parsed.PortalGateway)
		}
	}

	invalidHosts := []string{
		"",
		"https://portal.example.invalid",
		"http://portal.example.invalid",
		"portal.example.invalid:443",
		"portal.example.invalid/path",
		"portal.example.invalid?q=1",
		"portal.example.invalid#frag",
		"user@portal.example.invalid",
		" portal.example.invalid",
		"portal.example.invalid ",
		"portal.example.invalid\n",
		".portal.example.invalid",
		"portal.example.invalid.",
		"portal..example.invalid",
		"[::1]",
		`portal\evil.invalid`,
	}
	for _, raw := range invalidHosts {
		parsed := loadSITExportEndpoints(func(k string) string {
			if k == sitPortalHostEnv {
				return raw
			}
			return ""
		})
		if parsed.PortalHost != "" {
			t.Fatalf("invalid portal host %q was accepted as %q", raw, parsed.PortalHost)
		}
	}

	invalidGateways := []string{
		"",
		"127.0.0.1",
		":443",
		"127.0.0.1:0",
		"127.0.0.1:65536",
		"127.0.0.1:0443",
		"127.0.0.1:+443",
		"127.0.0.1:-1",
		"127.0.0.1:abc",
		"https://127.0.0.1:443",
		" 127.0.0.1:443",
		"127.0.0.1:443 ",
		"127.0.0.1:443\n",
		"bad host:443",
		"user@host.example.invalid:443",
		"host.example.invalid/path:443",
		".host.example.invalid:443",
		"host.example.invalid.:443",
	}
	for _, raw := range invalidGateways {
		parsed := loadSITExportEndpoints(func(k string) string {
			if k == sitPortalGatewayEnv {
				return raw
			}
			return ""
		})
		if parsed.PortalGateway != "" {
			t.Fatalf("invalid portal gateway %q was accepted as %q", raw, parsed.PortalGateway)
		}
	}

	invalidOrigins := []string{
		"",
		"http://functions.example.invalid:8443",
		"https://functions.example.invalid:8443/",
		"https://functions.example.invalid:8443/api",
		"https://user:pass@functions.example.invalid:8443",
		"https://functions.example.invalid:0",
		"https://functions.example.invalid:65536",
		"https://functions.example.invalid:",
		"https://functions.example.invalid?q=1",
		"https://functions.example.invalid#frag",
		" https://functions.example.invalid:8443",
		"https://functions.example.invalid:8443\n",
		"https://",
	}
	for _, raw := range invalidOrigins {
		parsed := loadSITExportEndpoints(func(k string) string {
			if k == sitExportFunctionsOriginEnv {
				return raw
			}
			return ""
		})
		if parsed.FunctionsOrigin != "" {
			t.Fatalf("invalid functions origin %q was accepted as %q", raw, parsed.FunctionsOrigin)
		}
	}
}

func TestAcceptanceREQ2026122501IsSITPortalOrigin(t *testing.T) {
	clearSITExportEnv(t)
	for _, candidate := range []string{"", "https://", "https://portal.example.invalid"} {
		if isSITPortalOrigin(candidate) {
			t.Fatalf("isSITPortalOrigin(%q) must be false when env unset", candidate)
		}
	}

	t.Setenv(sitPortalHostEnv, "https://portal.example.invalid")
	if isSITPortalOrigin("https://portal.example.invalid") {
		t.Fatal("invalid env with scheme must not match")
	}

	t.Setenv(sitPortalHostEnv, "portal.example.invalid")
	if !isSITPortalOrigin("https://portal.example.invalid") {
		t.Fatal("exact matching origin must return true")
	}
	for _, bad := range []string{
		"",
		"https://",
		"http://portal.example.invalid",
		"https://portal.example.invalid:443",
		"https://portal.example.invalid/",
		"https://portal.example.invalid@evil.invalid",
		"https://portal.example.invalid.invalid",
		"https://other.example.invalid",
	} {
		if isSITPortalOrigin(bad) {
			t.Fatalf("untrusted origin %q unexpectedly matched", bad)
		}
	}
}

func TestAcceptanceREQ2026122501InstallSITExportShopsEnv(t *testing.T) {
	var hits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/api/p4/v1/pilot-shops" {
			http.Error(w, "bad path", http.StatusNotFound)
			return
		}
		fmt.Fprint(w, `{"items":[{"shop_id":"synthetic-env","label":"Synthetic Env"}]}`)
	}))
	defer upstream.Close()

	roots := x509.NewCertPool()
	roots.AddCert(upstream.Certificate())

	newSITApp := func(t *testing.T, publicOrigin string) (*App, string) {
		t.Helper()
		a, session := setupExportShopEmployee(t)
		a.Config.HA = &HAConfig{DeploymentEnvironment: "sit", ClusterID: sitWorkspaceCluster}
		a.Config.PublicOrigin = publicOrigin
		return a, session
	}

	expectScopeInvalid := func(t *testing.T, err error) {
		t.Helper()
		if err == nil {
			t.Fatal("expected EXPORT_SHOPS_TLS_SCOPE_INVALID error, got nil")
		}
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Code != "EXPORT_SHOPS_TLS_SCOPE_INVALID" || apiErr.Status != http.StatusServiceUnavailable {
			t.Fatalf("unexpected error: %v", err)
		}
	}

	t.Run("missing-portal-host", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitExportFunctionsOriginEnv, upstream.URL)
		a, _ := newSITApp(t, "https://portal.example.invalid")
		h, err := a.InstallSITExportShops(roots)
		if h != nil {
			t.Fatal("expected nil handler")
		}
		expectScopeInvalid(t, err)
	})

	t.Run("missing-functions-origin", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		a, _ := newSITApp(t, "https://portal.example.invalid")
		h, err := a.InstallSITExportShops(roots)
		if h != nil {
			t.Fatal("expected nil handler")
		}
		expectScopeInvalid(t, err)
	})

	t.Run("invalid-functions-origin", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		t.Setenv(sitExportFunctionsOriginEnv, "http://127.0.0.1:8443")
		a, _ := newSITApp(t, "https://portal.example.invalid")
		h, err := a.InstallSITExportShops(roots)
		if h != nil {
			t.Fatal("expected nil handler")
		}
		expectScopeInvalid(t, err)
	})

	t.Run("mismatched-public-origin", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		t.Setenv(sitExportFunctionsOriginEnv, upstream.URL)
		a, _ := newSITApp(t, "https://other.example.invalid")
		h, err := a.InstallSITExportShops(roots)
		if h != nil {
			t.Fatal("expected nil handler")
		}
		expectScopeInvalid(t, err)
	})

	t.Run("nil-roots", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		t.Setenv(sitExportFunctionsOriginEnv, upstream.URL)
		a, _ := newSITApp(t, "https://portal.example.invalid")
		h, err := a.InstallSITExportShops(nil)
		if h != nil {
			t.Fatal("expected nil handler")
		}
		expectScopeInvalid(t, err)
	})

	t.Run("configured-from-env-forwards-to-upstream", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		t.Setenv(sitExportFunctionsOriginEnv, upstream.URL)
		a, session := newSITApp(t, "https://portal.example.invalid")
		h, err := a.InstallSITExportShops(roots)
		if err != nil || h == nil {
			t.Fatalf("InstallSITExportShops failed: handler=%v err=%v", h, err)
		}
		before := hits.Load()
		req := httptest.NewRequest(http.MethodGet, ExportShopsPath, nil)
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if basePlatformDelivery {
			if w.Code != http.StatusServiceUnavailable || hits.Load() != before {
				t.Fatalf("baseplatform expected 503 with 0 hits, got status=%d hits=%d", w.Code, hits.Load()-before)
			}
			return
		}
		if w.Code != http.StatusOK || hits.Load() != before+1 {
			t.Fatalf("expected 200 and 1 upstream hit, got status=%d hits=%d body=%s", w.Code, hits.Load()-before, w.Body.String())
		}
		var out exportShopList
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || len(out.Items) != 1 || out.Items[0].ShopID != "synthetic-env" {
			t.Fatalf("unexpected response body: %s (err=%v)", w.Body.String(), err)
		}
	})
}

func TestAcceptanceREQ2026122501InstallSITExportEmployeePortalEnv(t *testing.T) {
	newSITApp := func(t *testing.T, publicOrigin string) (*App, string) {
		t.Helper()
		a, session := setupExportShopEmployee(t)
		a.Config.HA = &HAConfig{DeploymentEnvironment: "sit", ClusterID: sitWorkspaceCluster}
		a.Config.PublicOrigin = publicOrigin
		return a, session
	}

	routeRegistered := func(a *App) bool {
		req := httptest.NewRequest(http.MethodGet, ExportShopsPath, nil)
		_, pattern := a.Mux.Handler(req)
		return pattern != ""
	}

	t.Run("missing-portal-host-does-not-register", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalGatewayEnv, "127.0.0.1:8443")
		a, _ := newSITApp(t, "https://portal.example.invalid")
		a.InstallSITExportEmployeePortal()
		if routeRegistered(a) {
			t.Fatal("route must not register when portal host is unset")
		}
	})

	t.Run("missing-gateway-does-not-register", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		a, _ := newSITApp(t, "https://portal.example.invalid")
		a.InstallSITExportEmployeePortal()
		if routeRegistered(a) {
			t.Fatal("route must not register when portal gateway is unset")
		}
	})

	t.Run("invalid-gateway-does-not-register", func(t *testing.T) {
		for _, badGW := range []string{"127.0.0.1", ":443", "127.0.0.1:0", "127.0.0.1:65536", "https://127.0.0.1:443"} {
			clearSITExportEnv(t)
			t.Setenv(sitPortalHostEnv, "portal.example.invalid")
			t.Setenv(sitPortalGatewayEnv, badGW)
			a, _ := newSITApp(t, "https://portal.example.invalid")
			a.InstallSITExportEmployeePortal()
			if routeRegistered(a) {
				t.Fatalf("route must not register for invalid gateway %q", badGW)
			}
		}
	})

	t.Run("mismatched-public-origin-does-not-register", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		t.Setenv(sitPortalGatewayEnv, "127.0.0.1:8443")
		a, _ := newSITApp(t, "https://other.example.invalid")
		a.InstallSITExportEmployeePortal()
		if routeRegistered(a) {
			t.Fatal("route must not register when PublicOrigin mismatches portal host")
		}
	})

	t.Run("configured-dials-env-gateway", func(t *testing.T) {
		clearSITExportEnv(t)
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		var dialed atomic.Int32
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				dialed.Add(1)
				_ = conn.Close()
			}
		}()
		defer func() {
			_ = ln.Close()
			<-done
		}()

		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		t.Setenv(sitPortalGatewayEnv, ln.Addr().String())
		a, session := newSITApp(t, "https://portal.example.invalid")
		a.InstallSITExportEmployeePortal()
		if !routeRegistered(a) {
			t.Fatal("expected employee portal route to register when host and gateway are valid")
		}

		req := httptest.NewRequest(http.MethodGet, ExportShopsPath, nil)
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		w := httptest.NewRecorder()
		a.Mux.ServeHTTP(w, req)
		if dialed.Load() < 1 {
			t.Fatalf("expected DialContext to dial env gateway %s, got dialed=%d status=%d", ln.Addr().String(), dialed.Load(), w.Code)
		}
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 after closed gateway socket, got %d", w.Code)
		}
	})
}

func TestAcceptanceREQ2026122501NotificationPortalHostFailClosed(t *testing.T) {
	const brand = "11111111111111111111111111111111"
	a := reviewNotifyFixture(t, brand)
	finishReviewNotify(t, a, brand)

	var ex Execution
	if err := a.DB.Take(&ex, "id = ?", "review-ex").Error; err != nil {
		t.Fatal(err)
	}
	ownerBinding := TaskNotificationRecipientBinding{Kind: "person", EmployeeID: "user", ProviderID: "ou_fixture"}

	t.Run("unset-env-emits-no-link", func(t *testing.T) {
		clearSITExportEnv(t)
		a.Config.PublicOrigin = "https://portal.example.invalid"
		text, err := a.reviewNotificationText(a.DB, ex, ownerBinding)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(text, "https://portal.example.invalid") || !strings.Contains(text, "请登录员工工作站") {
			t.Fatalf("expected fail-closed text without link, got %q", text)
		}
		sender := &cardCapture{}
		a.sendNotificationCard(context.Background(), sender, ex, ownerBinding, TaskNotification{
			ID: "n-unset", Kind: "person", ProviderID: "ou_fixture", Trigger: "RESULT:00", Text: text,
		})
		if len(sender.cards) != 1 || sender.cards[0].link != "" {
			t.Fatalf("expected empty card link when env unset, got %+v", sender.cards)
		}
	})

	t.Run("matching-env-emits-owner-link", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		a.Config.PublicOrigin = "https://portal.example.invalid"
		wantLink := "https://portal.example.invalid/workspace/review-result?brand_id=" + brand + "&task_id=review-task"
		text, err := a.reviewNotificationText(a.DB, ex, ownerBinding)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(text, wantLink) {
			t.Fatalf("expected owner link %q in text %q", wantLink, text)
		}
		sender := &cardCapture{}
		a.sendNotificationCard(context.Background(), sender, ex, ownerBinding, TaskNotification{
			ID: "n-match", Kind: "person", ProviderID: "ou_fixture", Trigger: "RESULT:00", Text: text,
		})
		if len(sender.cards) != 1 || sender.cards[0].link != wantLink {
			t.Fatalf("expected card link %q, got %+v", wantLink, sender.cards)
		}
	})

	t.Run("mismatched-origin-emits-no-link", func(t *testing.T) {
		clearSITExportEnv(t)
		t.Setenv(sitPortalHostEnv, "portal.example.invalid")
		a.Config.PublicOrigin = "https://portal.example.invalid.evil.invalid"
		text, err := a.reviewNotificationText(a.DB, ex, ownerBinding)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(text, "evil.invalid") || !strings.Contains(text, "请登录员工工作站") {
			t.Fatalf("expected fail-closed text for untrusted origin, got %q", text)
		}
		sender := &cardCapture{}
		a.sendNotificationCard(context.Background(), sender, ex, ownerBinding, TaskNotification{
			ID: "n-mismatch", Kind: "person", ProviderID: "ou_fixture", Trigger: "RESULT:00", Text: text,
		})
		if len(sender.cards) != 1 || sender.cards[0].link != "" {
			t.Fatalf("expected empty card link for untrusted origin, got %+v", sender.cards)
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


class TestREQ2026122501ExportShopsEnvExtraction(unittest.TestCase):
    def test_no_hardcoded_sit_addresses_in_export_shops(self) -> None:
        export_shops = (CORE_DIR / "export_shops.go").read_text(encoding="utf-8")
        for forbidden in FORBIDDEN_EXPORT_SHOPS_LITERALS:
            self.assertNotIn(
                forbidden,
                export_shops,
                f"Residual hardcoded SIT address {forbidden!r} must be removed from export_shops.go",
            )
        for env_name in REQUIRED_ENV_VARS:
            self.assertIn(
                env_name,
                export_shops,
                f"Expected environment variable {env_name!r} to be referenced in export_shops.go",
            )
        self.assertIn(
            "EXPORT_PORTAL_ORIGIN_INVALID",
            export_shops,
            "DialContext origin guard EXPORT_PORTAL_ORIGIN_INVALID must remain intact",
        )
        for filename in UPDATED_CORE_FILES_NO_CORPORATE_HOST:
            content = (CORE_DIR / filename).read_text(encoding="utf-8")
            self.assertNotIn(
                "rscsiyu-sit.baozun.com",
                content,
                f"Hardcoded SIT portal host must not appear in {filename}",
            )

    def test_go_behavioral_acceptance_default_and_baseplatform(self) -> None:
        go_exe = resolve_go_executable()
        backend_src = REPO_ROOT / "backend"
        with tempfile.TemporaryDirectory(prefix="req2026122501-") as tmp:
            backend_copy = Path(tmp) / "backend"
            shutil.copytree(
                backend_src,
                backend_copy,
                ignore=shutil.ignore_patterns("dist", ".git"),
            )
            test_file = backend_copy / "internal" / "core" / "req_20261225_01_acceptance_test.go"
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
                    "^TestAcceptanceREQ2026122501",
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
