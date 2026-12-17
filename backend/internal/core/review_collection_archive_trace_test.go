package core

import (
	"encoding/json"
	"testing"
)

func TestReviewCollectionArchivePendingAndSharedFile(t *testing.T) {
	for _, brand := range []string{"p4-bape-price-verification", "p4-columbia-review", "p4-rapido-review", anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			var a *App
			var s workspaceScope
			if brand != anfToolkitBrand && brand != hcoToolkitBrand {
				a, s = seedReviewCollection(t, brand)
			} else {
				a = reviewCollectionFixture(t)
				s = workspaceScope{brand: brand, app: anfHcoToolkitApp, module: "P4"}
			}
			for _, id := range []string{"pending", "shared"} {
				var phases []reviewCollectionArchivePhase
				for _, suffix := range []string{"original", "result"} {
					name := id + "-" + suffix
					file := FileRecord{ID: name, BrandID: s.brand, ApplicationID: s.app, ModuleID: "P4", TaskID: id, CreatedBy: "user", StorageKey: name, LineageID: name, SHA256: textHash(name), CreatedAt: now()}
					if err := a.DB.Create(&file).Error; err != nil {
						t.Fatal(err)
					}
					phases = append(phases, reviewCollectionArchivePhase{State: "VERIFIED", Files: []reviewCollectionArchiveFile{{name, file.SHA256}}})
				}
				archive := &reviewCollectionArchive{State: "PENDING", Inputs: phases[0], Output: phases[1]}
				if id == "shared" {
					archive.State = "VERIFIED"
					archive.Output = phases[0]
				}
				if brand != anfToolkitBrand && brand != hcoToolkitBrand {
					data := reviewFixture(id, s)
					if brand == "p4-rapido-review" {
						data.Identity.Operation = "coupon"
					}
					data.State = "ARCHIVE_PENDING"
					data.FileArchive = archive
					addReviewFixture(t, a, s, id, data, true)
				} else {
					row := reviewCollectionRow(t, a, brand, id, "user")
					data := collectionSchemaValue(t, string(row.Summary))
					data["file_archive"] = archive
					data["created_at"] = now()
					raw, err := json.Marshal(data)
					if err != nil {
						t.Fatal(err)
					}
					if err = a.DB.Model(&row).Update("summary", string(raw)).Error; err != nil {
						t.Fatal(err)
					}
				}
				detail := mgRequest(t, a, "GET", reviewPath(s, "/"+id)+"&date_basis=task_created", "admin", "", nil, 200)
				file := detail["file_archive"].(map[string]any)
				output := file["output"].(map[string]any)
				if file["state"] != "PENDING" || (id == "pending" && output["state"] != "VERIFIED") || (id == "shared" && (output["state"] == "VERIFIED" || len(output["files"].([]any)) != 0)) {
					t.Fatal(id, file)
				}
			}
			stats := mgRequest(t, a, "GET", reviewPath(s, "/summary")+"&date_basis=task_created", "admin", "", nil, 200)
			if stats["archive_verified"] != float64(0) || stats["archive_pending"] != float64(2) {
				t.Fatal(stats)
			}
		})
	}
}

func TestReviewCollectionSystemTrace(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-columbia-review")
	if err := a.DB.AutoMigrate(&reviewSchedule{}, &Execution{}, &OperationReceipt{}); err != nil {
		t.Fatal(err)
	}
	system := Principal{Kind: "system", Subject: "ops-core"}
	for _, status := range []string{"DISPATCHED", "BLOCKED", "EXPIRED"} {
		id := "task-" + status
		addReviewFixture(t, a, s, id, reviewFixture(id, s), true)
		ex := Execution{ID: newID(), SourceApplication: "ops-p4-review", EmployeeID: "user", BrandID: s.brand, Envelope: map[string]any{"task_id": id, "application_id": s.app}, Revision: 1}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
		mrUpdate(t, a, &serviceTaskBinding{}, "task_id = ?", id, map[string]any{"execution_id": ex.ID})
		want := "automation.expiry"
		if status == "EXPIRED" {
			if err := auditExecution(a.DB, system, want, ex, "partial", nil); err != nil {
				t.Fatal(err)
			}
		} else {
			row := reviewSchedule{ID: newID(), ExecutionID: ex.ID, TaskID: id, EmployeeID: "user", BrandID: s.brand, ApplicationID: s.app, Status: status, DueAt: now()}
			if err := a.DB.Create(&row).Error; err != nil {
				t.Fatal(err)
			}
			if err := auditScheduleChange(a.DB, system, row, ex, "TEST"); err != nil {
				t.Fatal(err)
			}
			want = "automation.schedule.dispatch"
			if status == "BLOCKED" {
				want = "automation.schedule.block"
			}
		}
		var original AuditEvent
		if err := a.DB.Where("action = ?", want).Take(&original).Error; err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{"employee_id", "task_id", "execution_id", "module_id", "actor", "source", "category", "application", "brand", "action", "schedule_id"} {
			if bad == "schedule_id" && status == "EXPIRED" {
				continue
			}
			var valid AuditEvent
			if err := a.DB.Where("id = ?", original.ID).Take(&valid).Error; err != nil {
				t.Fatal(err)
			}
			valid.ID, valid.EventID = newID(), newID()
			switch bad {
			case "actor":
				valid.ActorID = "other"
			case "source":
				valid.Source = "ops-p4-review"
			case "category":
				valid.Category = "BUSINESS"
			case "application":
				valid.ApplicationID = "another"
			case "brand":
				valid.BrandID = "another"
			case "action":
				valid.Action = "automation.execution.event"
			default:
				valid.Details[bad] = "another"
			}
			if err := a.DB.Create(&valid).Error; err != nil {
				t.Fatal(err)
			}
		}
		detail := mgRequest(t, a, "GET", reviewPath(s, "/"+id), "admin", "", nil, 200)
		trace := detail["trace"].(map[string]any)["audit_events"].(map[string]any)
		rows := trace["items"].([]any)
		if len(rows) != 1 || rows[0].(map[string]any)["action"] != want || rows[0].(map[string]any)["event_id"] != original.ID {
			t.Fatalf("%s: %v", id, trace)
		}
	}
}
