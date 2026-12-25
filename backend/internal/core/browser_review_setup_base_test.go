//go:build baseplatform

package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func browserSetupFixture(t *testing.T, brand string, scheduled bool, signature string) (releasedReviewFixture, map[string]any, time.Time) {
	t.Helper()
	f := newReleasedReviewFixture(t, brand)
	seedNotificationFixture(t, f.a)
	if err := MigrateExecutionDisplayNames(f.a.DB); err != nil {
		t.Fatal(err)
	}
	const id = "browser-setup"
	req := f.workspaceRequest(id)
	var view map[string]any
	if err := json.Unmarshal(req.Summary, &view); err != nil {
		t.Fatal(err)
	}
	view["preparation_state"] = "DRAFT"
	view["created_at"] = now().UTC().Format(time.RFC3339Nano)
	view["brand"] = strings.TrimSuffix(releasedReviewShop(brand), "0S01")
	req.Summary = mustJSON(view)
	req.Payload = mustJSON(map[string]any{"task": view})
	f.send(t, "POST", f.workspacePath(), "", f.workspace, req, 201)
	intent := f.scope(id)
	intent["employee_id"] = "user"
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
	binding := f.scope(id)
	delete(binding, "task_id")
	f.send(t, "PUT", "/service-task-bindings/"+id, f.login, "", binding, 200)
	env := f.envelope(id)
	env["task_type"] = browserReviewType
	view["preparation_state"] = "FROZEN"
	view["execution_device"] = "browser"
	due := now().Add(time.Minute)
	if scheduled {
		view["scheduled_for"] = due.Format(time.RFC3339Nano)
	}
	task := copyMap(view)
	hash := textHash("preview")
	task["parameters"] = map[string]any{"activity_id": "P1"}
	task["_preparation_results"] = map[string]any{hash: map[string]any{"result": map[string]any{"preview_sha256": hash}}}
	task["dispatch_issued_at"] = env["issued_at"]
	if signature != "" {
		task["_browser_setup_digest"] = signature
	}
	put := replaceWorkspaceRequest{ExpectedRevision: 1, Summary: mustJSON(view), Payload: mustJSON(map[string]any{"task": task})}
	f.send(t, "PUT", f.workspacePath()+"/"+id, "", f.workspace, put, 200)
	return f, env, due
}

func seedBrowserGrantReceipt(t *testing.T, a *App, g Grant) OperationReceipt {
	t.Helper()
	var actor Employee
	if err := a.DB.First(&actor, "id = ?", "user").Error; err != nil {
		t.Fatal(err)
	}
	actor.Superadmin = true
	if err := a.DB.Save(&actor).Error; err != nil {
		t.Fatal(err)
	}
	g.GrantedBy = actor.ID
	if err := a.DB.Create(&g).Error; err != nil {
		t.Fatal(err)
	}
	row := OperationReceipt{OperationID: testReceiptID, OperationIDHash: receiptOperationHash(testReceiptID), Generation: 1,
		OperationType: "employee.grant.create", EmployeeID: actor.ID, AcknowledgementState: receiptUnacknowledged}
	if err := recordCommittedOperation(a.DB, &row, actor, g); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&OperationEmployeeGate{EmployeeID: actor.ID, Generation: 1, OperationIDHash: &row.OperationIDHash}).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func TestBrowserSetupAtomicDispatch(t *testing.T) {
	for _, tc := range []struct {
		brand             string
		scheduled, notify bool
	}{
		{"11111111111111111111111111111111", false, true}, {"22222222222222222222222222222222", true, true}, {"11111111111111111111111111111111", true, false},
	} {
		t.Run(tc.brand, func(t *testing.T) {
			f, env, due := browserSetupFixture(t, tc.brand, tc.scheduled, "")
			db := f.a.DB
			path, status, body := "/automation/my-review-executions", 202, env
			if tc.scheduled {
				path, status, body = "/automation/my-review-schedules", 201, map[string]any{"envelope": env, "due_at": due}
			}
			submit := func(code int) map[string]any {
				t.Helper()
				return f.send(t, "POST", path, f.login, "", body, code)
			}
			setup := map[string]any{"display_name": "合成测试名称"}
			env["browser_setup"] = setup
			submit(422)
			setup["notification"] = nil
			if !tc.scheduled {
				receipt := seedBrowserGrantReceipt(t, f.a, Grant{ID: "self-grant", EmployeeID: "user", BrandID: "nb", ApplicationID: "na", ModuleID: "P1",
					Epoch: 1, Status: "ACTIVE", Revision: 1, Actions: []string{"view"}, StartsAt: syntheticGrantStart()})
				var app Application
				if err := db.First(&app, "id = ?", "na").Error; err != nil {
					t.Fatal(err)
				}
				actions := app.Actions
				app.Actions = []string{"execute"}
				if err := db.Save(&app).Error; err != nil {
					t.Fatal(err)
				}
				submit(409)
				app.Actions = actions
				if err := db.Save(&app).Error; err != nil {
					t.Fatal(err)
				}
				expired := now().Add(-time.Minute)
				if err := db.Model(&Grant{}).Where("id = ?", "self-grant").Update("expires_at", expired).Error; err != nil {
					t.Fatal(err)
				}
				submit(409)
				if err := db.Model(&Grant{}).Where("id = ?", "self-grant").Update("expires_at", nil).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", false).Error; err != nil {
					t.Fatal(err)
				}
				submit(409)
				if err := db.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", true).Error; err != nil {
					t.Fatal(err)
				}
				for _, state := range []string{receiptUnknown, receiptPending, receiptCommitted} {
					if err := db.Model(&receipt).Update("state", state).Error; err != nil {
						t.Fatal(err)
					}
					if state != receiptCommitted {
						submit(409)
					}
				}
			}
			pref := map[string]any{"enabled": true, "kind": "person", "recipient_id": immediateNotificationRecipient, "include_result": true,
				"additional_recipient_ids": []string{peerBinding}}
			setup["notification"] = pref
			submit(404)
			for _, model := range []any{&executionDisplayName{}, &reviewSchedule{}, &TaskNotification{}} {
				var n int64
				if err := db.Model(model).Count(&n).Error; err != nil || n != 0 {
					t.Fatalf("partial write %T: %d %v", model, n, err)
				}
			}
			if tc.scheduled {
				delete(pref, "additional_recipient_ids")
			} else {
				addSelfTarget(t, f.a, peerBinding)
				submit(404) // The directory hides a recipient outside this brand.
				for _, v := range []any{
					&BrandMembership{EmployeeID: "target", BrandID: tc.brand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
					&ModuleMembership{EmployeeID: "target", BrandID: tc.brand, ModuleID: "P4", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
					&Grant{ID: "target-access", EmployeeID: "target", BrandID: tc.brand, Epoch: 1, ModuleID: "P4", ApplicationID: "p4-paired-review", Actions: []string{"view"}, StartsAt: syntheticGrantStart(), Status: "ACTIVE", Revision: 1},
				} {
					if err := db.Create(v).Error; err != nil {
						t.Fatal(err)
					}
				}
				pref["remind_at"] = now().Add(time.Minute)
			}
			if !tc.notify {
				setup["notification"] = nil
			}
			result := submit(status)
			id := result["execution_id"].(string)
			if submit(status)["execution_id"] != id {
				t.Fatal("replay returned a different execution")
			}
			setup["display_name"] = "其他名称"
			submit(409)
			setup["display_name"] = "合成测试名称"
			if tc.notify {
				setup["notification"] = nil
			} else {
				setup["notification"] = pref
			}
			submit(409)
			var ex Execution
			if err := db.First(&ex, "id = ?", id).Error; err != nil {
				t.Fatal(err)
			}
			if _, ok := ex.Envelope["browser_setup"]; ok || strings.Contains(string(mustJSON(result)), "合成测试名称") {
				t.Fatal("private data leaked")
			}
			var name executionDisplayName
			if err := db.First(&name, "execution_id = ?", id).Error; err != nil || name.DisplayName != "合成测试名称" || name.Revision != 1 {
				t.Fatal(err, name)
			}
			var rows []TaskNotification
			if err := db.Find(&rows, "execution_id = ?", id).Error; err != nil {
				t.Fatal(err)
			}
			want := map[string]string{}
			if tc.scheduled {
				want[reviewAdvance] = advancePending
			}
			if tc.notify {
				want["REMINDER"] = "PENDING"
				want["RESULT:00"] = "AWAITING"
				if tc.scheduled {
					want["REMINDER"] = "SUPPRESSED"
				} else {
					want["REMINDER:01"] = "PENDING"
					want["RESULT:01"] = "AWAITING"
				}
			}
			if len(rows) != len(want) {
				t.Fatalf("notification count %d want %d", len(rows), len(want))
			}
			for _, row := range rows {
				if row.Trigger == reviewAdvance && (row.RecipientID != immediateNotificationRecipient || !row.RemindAt.Equal(due.Add(-5*time.Minute))) {
					t.Fatal("expected an independent owner reminder five minutes before the schedule")
				}
				if row.Status != want[row.Trigger] {
					t.Fatalf("%s: %s", row.Trigger, row.Status)
				}
			}
			if !tc.scheduled {
				gate, err := lockOperationGate(db, "user")
				if err != nil {
					t.Fatal(err)
				}
				row, err := lockOperationReceipt(db, receiptOperationHash(testReceiptID))
				if err != nil || !gateOwnsReceipt(gate, row) || row.AcknowledgementState != receiptUnacknowledged {
					t.Fatal("original gate changed", err)
				}
			}
		})
	}
}

func TestBrowserSetupRequiresOriginalGrant(t *testing.T) {
	f, env, due := browserSetupFixture(t, "22222222222222222222222222222222", true, "")
	db := f.a.DB
	env["browser_setup"] = map[string]any{"display_name": "授权隔离验证", "notification": nil}
	body := map[string]any{"envelope": env, "due_at": due}
	submit := func(status int) {
		t.Helper()
		out := f.send(t, "POST", "/automation/my-review-schedules", f.login, "", body, status)
		if status == 409 && out["error"].(map[string]any)["code"] != "OPERATION_GATE_OCCUPIED" {
			t.Fatal("wrong denial", out)
		}
	}
	const other = "grant-target"
	brand := BrandMembership{EmployeeID: other, BrandID: "nb", Active: true, Confirmed: true, Epoch: 1}
	module := ModuleMembership{EmployeeID: other, BrandID: "nb", ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1}
	permission := Permission{ModuleID: "P1", ApplicationID: "na", Action: "view"}
	role := Role{ID: "review-role", Permissions: []Permission{permission}, Revision: 1}
	parallel := Grant{ID: "parallel", EmployeeID: other, BrandID: "nb", ApplicationID: "na", ModuleID: "P1",
		Epoch: 1, Status: "ACTIVE", Revision: 1, Actions: []string{"view"}, StartsAt: syntheticGrantStart()}
	for _, item := range []any{&Employee{ID: other, Status: "ACTIVE"}, &brand, &module, &role, &parallel} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	grant := parallel
	grant.ID, grant.Actions, grant.RoleID = "role-grant", nil, &role.ID
	seedBrowserGrantReceipt(t, f.a, grant)
	for _, membership := range []any{&brand, &module} {
		for _, change := range []struct {
			field   string
			off, on any
		}{
			{"active", false, true}, {"confirmed", false, true}, {"epoch", 2, 1},
		} {
			if err := db.Model(membership).Update(change.field, change.off).Error; err != nil {
				t.Fatal(err)
			}
			submit(409)
			if err := db.Model(membership).Update(change.field, change.on).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	// This employee still has view through a parallel grant, but the receipt's
	// own role no longer grants any action in the original module and app.
	role.Permissions = []Permission{{ModuleID: "P1", ApplicationID: "other", Action: "view"}, {ModuleID: "P2", ApplicationID: "na", Action: "view"}}
	if err := db.Save(&role).Error; err != nil {
		t.Fatal(err)
	}
	if err := authorizeAccess(db, Principal{Kind: "employee", EmployeeID: other}, "nb", "P1", "na", "view", false); err != nil {
		t.Fatal(err)
	}
	submit(409)
	role.Permissions = []Permission{permission}
	if err := db.Save(&role).Error; err != nil {
		t.Fatal(err)
	}
	submit(201)
}

func TestBrowserSetupBoundDigest(t *testing.T) {
	for _, scheduled := range []bool{false, true} {
		brand := "11111111111111111111111111111111"
		if scheduled {
			brand = "22222222222222222222222222222222"
		}
		t.Run(brand, func(t *testing.T) {
			setup := map[string]any{"display_name": "复查 <&>", "notification": nil}
			f, env, due := browserSetupFixture(t, brand, scheduled, digest(setup))
			path, status, body := "/automation/my-review-executions", 202, env
			if scheduled {
				path, status, body = "/automation/my-review-schedules", 201, map[string]any{"envelope": env, "due_at": due}
			}
			submit := func(code int) map[string]any {
				t.Helper()
				out := f.send(t, "POST", path, f.login, "", body, code)
				if code == 409 && out["error"].(map[string]any)["code"] != "IDEMPOTENCY_CONFLICT" {
					t.Fatal("wrong digest conflict", out)
				}
				return out
			}
			submit(409)
			env["browser_setup"] = map[string]any{"display_name": "替换名称", "notification": nil}
			submit(409)
			env["browser_setup"] = map[string]any{"display_name": setup["display_name"], "notification": map[string]any{
				"enabled": true, "kind": "person", "recipient_id": immediateNotificationRecipient,
			}}
			submit(409)
			env["browser_setup"] = setup
			id := submit(status)["execution_id"]
			if id == nil || submit(status)["execution_id"] != id {
				t.Fatal("bound replay mismatch")
			}
			delete(env, "browser_setup")
			submit(409)
		})
	}
}
