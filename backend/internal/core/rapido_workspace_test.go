package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"testing"
)

func TestRapidoExplicitCollectionRequiresItsOwnWorkspace(t *testing.T) {
	scope := TaskWorkspaceScope{ModuleID: "P4", BrandID: "synthetic-rapido", ApplicationID: "synthetic-rapido-app", VerifierRef: "rapido-workspace"}
	pair := ReviewPilotScope{scope.BrandID, scope.ApplicationID}
	config := func() Config {
		return Config{Mode: "test", SharedWorkload: &SharedWorkloadConfig{
			ServiceID: "business", VerifierRef: "archive", SigningKeyRef: "signing",
			RapidoCollection: &pair, WorkspaceScopes: []TaskWorkspaceScope{scope},
		}}
	}
	cfg := config()
	if err := cfg.validateSharedWorkload(); err != nil {
		t.Fatal(err)
	}
	if (&App{Config: cfg}).reviewScopeEnabled(pair.BrandID, pair.ApplicationID) {
		t.Fatal("an employee collection must not enroll an execution device")
	}
	for name, change := range map[string]func(*SharedWorkloadConfig){
		"no enrollment":     func(c *SharedWorkloadConfig) { c.RapidoCollection = nil },
		"no verifier":       func(c *SharedWorkloadConfig) { c.WorkspaceScopes = nil },
		"wrong brand":       func(c *SharedWorkloadConfig) { c.WorkspaceScopes[0].BrandID = "synthetic-other" },
		"wrong application": func(c *SharedWorkloadConfig) { c.WorkspaceScopes[0].ApplicationID = "other" },
		"wrong module":      func(c *SharedWorkloadConfig) { c.WorkspaceScopes[0].ModuleID = "P1" },
		"report":            func(c *SharedWorkloadConfig) { c.WorkspaceScopes[0].Report = "unapproved" },
		"no scope verifier": func(c *SharedWorkloadConfig) { c.WorkspaceScopes[0].VerifierRef = "" },
		"shared verifier":   func(c *SharedWorkloadConfig) { c.WorkspaceScopes[0].VerifierRef = c.VerifierRef },
		"duplicate":         func(c *SharedWorkloadConfig) { c.WorkspaceScopes = append(c.WorkspaceScopes, c.WorkspaceScopes[0]) },
		"placeholder": func(c *SharedWorkloadConfig) {
			c.RapidoCollection = &ReviewPilotScope{"UNVERIFIED", pair.ApplicationID}
		},
		"device": func(c *SharedWorkloadConfig) { c.ReviewPilots = []ReviewPilotScope{pair} },
	} {
		t.Run(name, func(t *testing.T) {
			c := config()
			change(c.SharedWorkload)
			if c.validateSharedWorkload() == nil {
				t.Fatal("unregistered collection scope accepted")
			}
		})
	}
	for _, reserved := range []string{bioreToolkitApp, "p4-bape-price-verification", "p4-anf-hco-review", "rituals-price-audit", "p4-columbia-review"} {
		c := config()
		c.SharedWorkload.RapidoCollection = &ReviewPilotScope{pair.BrandID, reserved}
		c.SharedWorkload.WorkspaceScopes[0].ApplicationID = reserved
		if c.validateSharedWorkload() == nil {
			t.Fatalf("accepted reserved application %s", reserved)
		}
	}
}

func TestRapidoWorkspaceRoutesUseOnlyExplicitApplicationBrandAndEmployee(t *testing.T) {
	seed := seedBioreApp(t, "view", "execute")
	const brand = "synthetic-rapido"
	const application = "synthetic-rapido-p4"
	if err := seed.DB.Create(&Brand{ID: brand, Name: brand, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	actions := []string{"view", "execute", "file.upload"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": application, "module_id": "P4", "name": "Synthetic", "actions": actions}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+application, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/P4", map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P4", "application_id": application, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 201)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "synthetic", VerifierRef: "archive", SigningKeyRef: "sign",
		WorkspaceScopes:  []TaskWorkspaceScope{{ModuleID: "P4", BrandID: brand, ApplicationID: application, VerifierRef: "rapido-scope"}},
		RapidoCollection: &ReviewPilotScope{brand, application}}
	key := func(value byte) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{value}, 32)) }
	vault := &MemoryVault{Values: map[string]string{"archive": textHash(key(1)), "sign": key(2), "rapido-scope": textHash(key(3))}}
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	app, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	body := func(owner string) *bytes.Reader {
		raw, _ := json.Marshal(createWorkspaceRequest{TaskID: "rapido-task", EmployeeID: owner, IdempotencyKey: "synthetic-original",
			RequestSHA256: textHash("synthetic"), Payload: json.RawMessage(`{}`), Summary: json.RawMessage(`{}`)})
		return bytes.NewReader(raw)
	}
	base := "/service-task-workspaces/P4/" + application + "/" + brand + "/tasks"
	archiveTestRequest(t, app, "POST", base, key(1), body("user"), nil, 401)
	archiveTestRequest(t, app, "POST", base, key(3), body("unregistered"), nil, 403)
	archiveTestRequest(t, app, "POST", base, key(3), body("user"), nil, 201)
	archiveTestRequest(t, app, "GET", base+"/rapido-task", key(3), nil, nil, 200)
	archiveTestRequest(t, app, "GET", "/service-task-workspaces/P4/"+application+"/another-brand/tasks/rapido-task", key(3), nil, nil, 403)
	archiveTestRequest(t, app, "GET", "/service-task-workspaces/P4/another-app/"+brand+"/tasks/rapido-task", key(3), nil, nil, 403)
}
