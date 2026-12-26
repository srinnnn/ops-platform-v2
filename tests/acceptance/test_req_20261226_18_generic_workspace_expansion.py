"""Locked acceptance tests for REQ-20261226-18: zero-brand P1/P3/P4 generic workspace expansion & runtime module_id."""

from pathlib import Path
import shutil
import subprocess
import sys
import unittest

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
CORE_DIR = BACKEND_DIR / "internal" / "core"
FUNCTIONS_DIR = REPO_ROOT / "functions"

GO_ACCEPTANCE_TEST = r'''package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestREQ2026122618WorkspaceCapAndGenericValidation(t *testing.T) {
	makeCfg := func(scopes []TaskWorkspaceScope) Config {
		return Config{
			Mode: "test",
			SharedWorkload: &SharedWorkloadConfig{
				ServiceID:       "generic-svc",
				VerifierRef:     "archive-ref",
				SigningKeyRef:   "sign-ref",
				WorkspaceScopes: scopes,
			},
		}
	}

	// 20 generic scopes across P1/P3/P4 must pass (exceeds old limit of 12)
	var scopes20 []TaskWorkspaceScope
	mods := []string{"P1", "P3", "P4"}
	for i := 0; i < 20; i++ {
		mod := mods[i%len(mods)]
		scopes20 = append(scopes20, TaskWorkspaceScope{
			ModuleID:      mod,
			ApplicationID: fmt.Sprintf("generic-app-%02d", i),
			BrandID:       fmt.Sprintf("brand-generic-%02d", i),
			VerifierRef:   fmt.Sprintf("ws-ref-%02d", i),
			Generic:       true,
		})
	}
	if err := makeCfg(scopes20).validateSharedWorkload(); err != nil {
		t.Fatalf("expected 20 generic scopes to pass, got %v", err)
	}

	// 64 generic scopes must pass; 65 must fail
	var scopes64 []TaskWorkspaceScope
	for i := 0; i < 64; i++ {
		scopes64 = append(scopes64, TaskWorkspaceScope{
			ModuleID:      mods[i%len(mods)],
			ApplicationID: fmt.Sprintf("cap-app-%02d", i),
			BrandID:       fmt.Sprintf("cap-brand-%02d", i),
			VerifierRef:   fmt.Sprintf("cap-ref-%02d", i),
			Generic:       true,
		})
	}
	if err := makeCfg(scopes64).validateSharedWorkload(); err != nil {
		t.Fatalf("expected 64 generic scopes to pass, got %v", err)
	}
	scopes65 := append(append([]TaskWorkspaceScope(nil), scopes64...), TaskWorkspaceScope{
		ModuleID:      "P4",
		ApplicationID: "cap-app-65",
		BrandID:       "cap-brand-65",
		VerifierRef:   "cap-ref-65",
		Generic:       true,
	})
	if err := makeCfg(scopes65).validateSharedWorkload(); err == nil {
		t.Fatal("expected 65 workspace scopes to fail validation")
	}

	// Invalid generic scopes must fail closed
	for _, bad := range []TaskWorkspaceScope{
		{ModuleID: "P2", ApplicationID: "p2-app", BrandID: "brand-01", VerifierRef: "ref-bad", Generic: true},
		{ModuleID: "P3", ApplicationID: "p3-app", BrandID: "brand-01", VerifierRef: "ref-bad", Report: "nope", Generic: true},
		{ModuleID: "P4", ApplicationID: "p4-app", BrandID: "brand-01", VerifierRef: "ref-bad", Report: "nope", Generic: true},
		{ModuleID: "P1", ApplicationID: "UNVERIFIED", BrandID: "brand-01", VerifierRef: "ref-bad", Generic: true},
		{ModuleID: "P1", ApplicationID: "p1-retired-daily-report", BrandID: "brand-01", VerifierRef: "ref-bad", Generic: true},
		{ModuleID: "P1", ApplicationID: "p1-app", BrandID: "UNVERIFIED", VerifierRef: "ref-bad", Generic: true},
		{ModuleID: "P1", ApplicationID: "p1-app", BrandID: "brand-01", VerifierRef: "ref-bad", Report: " bad ", Generic: true},
	} {
		if err := makeCfg([]TaskWorkspaceScope{bad}).validateSharedWorkload(); err == nil {
			t.Fatalf("expected invalid generic scope to be rejected: %+v", bad)
		}
	}

	// Non-generic P3 and arbitrary P1 must remain rejected
	for _, legacyBad := range []TaskWorkspaceScope{
		{ModuleID: "P3", ApplicationID: "p3-app", BrandID: "brand-01", VerifierRef: "ref-legacy", Generic: false},
		{ModuleID: "P1", ApplicationID: "p1-other-daily-report", BrandID: "brand-01", VerifierRef: "ref-legacy", Generic: false},
	} {
		if err := makeCfg([]TaskWorkspaceScope{legacyBad}).validateSharedWorkload(); err == nil {
			t.Fatalf("expected non-generic scope to remain rejected: %+v", legacyBad)
		}
	}
}

func TestREQ2026122618GenericP1P3P4EndToEndAndBasePlatformAdmission(t *testing.T) {
	seed := testApp(t)
	brand := "11111111111111111111111111111199"
	if err := seed.DB.Create(&Brand{ID: brand, Name: "GenericBrand", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand, map[string]any{
		"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "req18",
	}, 200)

	tok := func(b byte) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{b}, 32)) }
	cases := []struct {
		module    string
		appID     string
		wantEntry string
		ref       string
		secret    string
	}{
		{"P1", "p1-generic-report", "P1_REPORT_WORKSPACE", "ws-p1-generic", tok(11)},
		{"P3", "p3-generic-config", "P3_CONFIG_WORKSPACE", "ws-p3-generic", tok(12)},
		{"P4", "p4-generic-review", "P4_COLLECTOR_REVIEW", "ws-p4-generic", tok(13)},
	}

	var scopes []TaskWorkspaceScope
	vaultValues := map[string]string{
		"archive-ref": textHash(tok(10)),
		"sign-ref":    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
	}
	grantRev := 1
	for _, tc := range cases {
		actions := []string{"view", "execute", "file.upload", "file.download", "file.metadata.read"}
		mgWrite(t, seed, "POST", "/applications", map[string]any{
			"application_id": tc.appID, "module_id": tc.module, "name": tc.appID, "actions": actions,
		}, 201)
		mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+tc.appID, map[string]any{
			"module_id": tc.module, "enabled": true, "expected_revision": 0, "reason": "req18",
		}, 200)
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/"+tc.module, map[string]any{
			"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "req18",
		}, 200)
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
			"brand_id": brand, "module_id": tc.module, "application_id": tc.appID,
			"actions": actions, "expected_revision": grantRev, "reason": "req18",
		}, 201)
		grantRev++
		scopes = append(scopes, TaskWorkspaceScope{
			ModuleID: tc.module, ApplicationID: tc.appID, BrandID: brand, VerifierRef: tc.ref, Generic: true,
		})
		vaultValues[tc.ref] = textHash(tc.secret)
	}

	// Unregistered P3 app must still report NOT_RELEASED
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": "p3-unregistered", "module_id": "P3", "name": "Unregistered P3", "actions": []string{"view", "execute"},
	}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/p3-unregistered", map[string]any{
		"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "req18",
	}, 200)
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": brand, "module_id": "P3", "application_id": "p3-unregistered",
		"actions": []string{"view", "execute"}, "expected_revision": grantRev, "reason": "req18",
	}, 201)

	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}

	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID:       "req18-svc",
		VerifierRef:     "archive-ref",
		SigningKeyRef:   "sign-ref",
		WorkspaceScopes: scopes,
	}
	vault := &MemoryVault{Values: vaultValues}
	app, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}

	// Unregistered P3 returns NOT_RELEASED
	unreg := mgRequest(t, app, "GET", "/me/workbench-task-entry?brand_id="+brand+"&application_id=p3-unregistered", "user", "", nil, http.StatusOK)
	if unreg["entry"] != "" || unreg["reason"] != "NOT_RELEASED" {
		t.Fatalf("expected unregistered P3 to return NOT_RELEASED, got %#v", unreg)
	}

	for idx, tc := range cases {
		// 1) Workbench task entry returns expected generic entry
		entry := mgRequest(t, app, "GET", "/me/workbench-task-entry?brand_id="+brand+"&application_id="+tc.appID, "user", "", nil, http.StatusOK)
		if entry["module_id"] != tc.module || entry["entry"] != tc.wantEntry || entry["reason"] != "AVAILABLE" {
			t.Fatalf("unexpected task entry for %s: %#v", tc.module, entry)
		}

		// 2) Workspace task create, read, replace via real ServeHTTP (works in both default & baseplatform builds!)
		basePath := fmt.Sprintf("/service-task-workspaces/%s/%s/%s/tasks", tc.module, tc.appID, brand)
		taskID := fmt.Sprintf("req18-task-%s-%d", strings.ToLower(tc.module), idx)
		createBody, _ := json.Marshal(map[string]any{
			"task_id":         taskID,
			"employee_id":     "user",
			"idempotency_key": "idem-" + taskID,
			"request_sha256":  textHash("payload-" + taskID),
			"payload":         map[string]any{"step": "created"},
			"summary":         map[string]any{"state": "CREATED"},
		})
		created := archiveTestRequest(t, app, "POST", basePath, tc.secret, bytes.NewReader(createBody), nil, http.StatusCreated)
		if created["task_id"] != taskID || int(created["revision"].(float64)) != 1 {
			t.Fatalf("unexpected create response for %s: %#v", tc.module, created)
		}

		replaceBody, _ := json.Marshal(map[string]any{
			"expected_revision": 1,
			"payload":           map[string]any{"step": "updated"},
			"summary":           map[string]any{"state": "DONE"},
		})
		updated := archiveTestRequest(t, app, "PUT", basePath+"/"+taskID, tc.secret, bytes.NewReader(replaceBody), nil, http.StatusOK)
		if int(updated["revision"].(float64)) != 2 {
			t.Fatalf("unexpected replace response for %s: %#v", tc.module, updated)
		}

		// 3) Cross-scope bearer must be denied 403
		otherToken := cases[(idx+1)%len(cases)].secret
		archiveTestRequest(t, app, "GET", basePath+"/"+taskID, otherToken, nil, nil, http.StatusForbidden)

		// 4) Workspace file archive PUT + GET content works for P1, P3, and P4 generic workspaces
		content := []byte("generic-archive-" + tc.module)
		opID := "op-" + taskID
		filePath := basePath + "/" + taskID + "/files/" + opID
		archiveTestRequest(t, app, "PUT", filePath, tc.secret, bytes.NewReader(content), map[string]string{
			"Content-Type":        "application/octet-stream",
			"Content-Disposition": "attachment; filename=sample.bin",
			"X-File-Role":         "original",
			"X-File-SHA256":       textHash(string(content)),
			"X-File-Size":         fmt.Sprintf("%d", len(content)),
		}, http.StatusCreated)

		req := httptest.NewRequest("GET", "/api/core/v1"+filePath+"/content", nil)
		req.Header.Set("Authorization", "Bearer "+tc.secret)
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), content) {
			t.Fatalf("file readback failed for %s: status=%d body=%q", tc.module, rec.Code, rec.Body.String())
		}
	}
}
'''


class TestREQ2026122618GenericWorkspaceExpansion(unittest.TestCase):
    def test_risk_paths_registers_new_brand_branches_and_splits_aape_bape(self) -> None:
        cfg = yaml.safe_load((REPO_ROOT / "governance" / "risk-paths.yml").read_text(encoding="utf-8"))
        brands = cfg.get("brands") or {}
        self.assertIn("aape", brands)
        self.assertIn("bape", brands)
        self.assertIn("columbia", brands)
        self.assertIn("tory_burch", brands)
        self.assertEqual(brands["aape"]["branch_names"], ["brand/aape"])
        self.assertEqual(brands["bape"]["branch_names"], ["brand/bape"])
        self.assertIn("brand/columbia", brands["columbia"]["branch_names"])
        self.assertIn("brand/tory-burch", brands["tory_burch"]["branch_names"])

    def test_go_core_generic_workspace_and_baseplatform(self) -> None:
        if not shutil.which("go"):
            self.skipTest("go binary not available")
        test_file = CORE_DIR / "req_20261226_18_acceptance_test.go"
        test_file.write_text(GO_ACCEPTANCE_TEST, encoding="utf-8")
        try:
            for extra in ([], ["-tags=baseplatform"]):
                cmd = [
                    "go", "test", "-mod=readonly", "-count=1", *extra,
                    "-run", "^TestREQ2026122618", "./internal/core",
                ]
                proc = subprocess.run(cmd, cwd=BACKEND_DIR, capture_output=True, text=True)
                self.assertEqual(
                    proc.returncode, 0,
                    f"Go test failed ({cmd}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
                )
        finally:
            test_file.unlink(missing_ok=True)

    def test_openapi_declares_generic_workbench_entries(self) -> None:
        spec = (BACKEND_DIR / "docs" / "openapi.json").read_text(encoding="utf-8")
        for token in ("P1_REPORT_WORKSPACE", "P3_CONFIG_WORKSPACE", "P4_COLLECTOR_REVIEW"):
            self.assertIn(token, spec)

    def test_python_runtime_base_supports_module_id_and_preserves_p4_default(self) -> None:
        if str(FUNCTIONS_DIR) not in sys.path:
            sys.path.insert(0, str(FUNCTIONS_DIR))
        try:
            import httpx
            from fastapi import FastAPI, HTTPException, Request
            from fastapi.testclient import TestClient
        except ImportError:
            self.skipTest("fastapi/httpx not installed in current python")

        from p4.runtime_base import ReviewServiceConfig, create_review_service_app
        from p4.web_auth import CoreSessionAuthorizer, SESSION_COOKIE

        seen_modules: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/core/v1/me":
                return httpx.Response(200, json={"employee_id": "emp-18", "status": "ACTIVE"})
            if request.url.path == "/api/core/v1/me/permissions":
                mod = request.url.params.get("module_id", "")
                seen_modules.append(mod)
                return httpx.Response(
                    200,
                    json={
                        "employee_id": "emp-18",
                        "brand_id": request.url.params.get("brand_id"),
                        "permissions": [
                            {
                                "module_id": mod,
                                "application_id": request.url.params.get("application_id"),
                                "action": "view",
                            }
                        ],
                    },
                )
            return httpx.Response(404)

        auth = CoreSessionAuthorizer(
            public_origin="https://portal.example.test",
            core_origin="https://core.example.test",
            http_transport=httpx.MockTransport(handler),
        )
        cfg = ReviewServiceConfig(
            public_origin="https://portal.example.test",
            core_origin="https://core.example.test",
            allowed_scopes=frozenset({("brand-18", "app-18")}),
        )

        from fastapi import APIRouter

        class ProbeModule:
            name = "probe"

            def build_router(self, runtime):
                router = APIRouter()

                @router.get("/probe/default")
                def probe_default(request: Request):
                    return {"emp": runtime.authorize(request, brand_id="brand-18", application_id="app-18", actions=("view",))}

                @router.get("/probe/{mod}")
                def probe_mod(mod: str, request: Request):
                    return {
                        "emp": runtime.authorize(
                            request, brand_id="brand-18", application_id="app-18", actions=("view",), module_id=mod
                        )
                    }

                return router

        app: FastAPI = create_review_service_app(cfg, modules=(ProbeModule(),), authorizer=auth)
        client = TestClient(app)
        cookies = {SESSION_COOKIE: "valid-session-token"}

        self.assertEqual(client.get("/probe/default", cookies=cookies).status_code, 200)
        self.assertEqual(client.get("/probe/P1", cookies=cookies).status_code, 200)
        self.assertEqual(client.get("/probe/P3", cookies=cookies).status_code, 200)
        self.assertEqual(client.get("/probe/P9", cookies=cookies).status_code, 422)
        self.assertEqual(seen_modules, ["P4", "P1", "P3"])


if __name__ == "__main__":
    unittest.main()
