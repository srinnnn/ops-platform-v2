package core

import (
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func sitHistoryDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	t.Cleanup(func() { pool.Close() })
	if err := db.AutoMigrate(&Execution{}, &Resource{}, &AccountLock{}, &FileUploadIntent{}, &TaskNotification{},
		&OperationEmployeeGate{}, &OperationReceipt{}, &reviewSessionGrant{}, &serviceTaskBinding{}, &IdempotencyRecord{}, &AuditEvent{}); err != nil {
		t.Fatal(err)
	}
	return db
}

func sitHistoryInsert(t *testing.T, db *gorm.DB, values ...any) {
	t.Helper()
	for _, v := range values {
		if err := db.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
}

func sitHistoryFixture(t *testing.T, db *gorm.DB, at time.Time, id, brand string, frozen bool) {
	t.Helper()
	expired, beat := at.Add(-time.Hour), at.Add(-2*time.Hour)
	task := "task-" + id
	x := Execution{ID: id, Revision: 8, ResourceID: "last-" + id, LeaseID: "lease-" + id, Fence: 4, AccountRef: "shop-" + id,
		EmployeeID: "operator", BrandID: brand, SourceApplication: "ops-p4-review", Kind: "EMPLOYEE_AGENT", State: "OUTCOME_UNKNOWN",
		ClosureState: "REVIEW_REQUIRED", LeaseExpiresAt: &expired, ExpiresAt: expired,
		Envelope: map[string]any{"task_id": task, "application_id": anfHcoToolkitApp, "task_type": "review"}}
	b := serviceTaskBinding{ID: bindingID("service", task), ServiceID: "service", EmployeeID: x.EmployeeID, ExecutionID: id, ExpiresAt: &expired,
		SharedTaskScope: SharedTaskScope{ModuleID: "P4", ApplicationID: anfHcoToolkitApp, TaskID: task, BrandID: brand}}
	if frozen {
		x.State, x.ClosureState, x.ErrorCode, x.RecoveryRef = "FAILED", "RECEIVED", recoveryIncomplete, digest(id)
		m := IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, id), Owner: id, Response: "true", CreatedAt: expired}
		e := AuditEvent{ID: "freeze-" + id, EventID: "event-" + id, Action: "automation.review_recovery.freeze", Status: "success",
			BrandID: brand, ApplicationID: b.ApplicationID, Details: map[string]any{"execution_id": id, "revision": x.Revision - 1}}
		sitHistoryInsert(t, db, &x, &b, &m, &e)
		return
	}
	r := Resource{ID: x.ResourceID, EmployeeID: x.EmployeeID, OwnerSubject: x.EmployeeID, Generation: 1, Kind: x.Kind, State: "QUARANTINED", LastHeartbeat: &beat}
	hash := digest(x.ResourceID)
	g := reviewSessionGrant{Challenge: "claimed-" + id, EmployeeID: x.EmployeeID, BrandID: brand, ApplicationID: b.ApplicationID,
		TaskID: task, ExecutionID: id, ResourceID: r.ID, ExpiresAt: expired, RedeemBy: beat, CredentialHash: &hash}
	sitHistoryInsert(t, db, &x, &b, &r, &g)
	// A different, already redeemed temporary resource and an unused approval.
	r.ID, r.State = "old-"+id, "OFFLINE"
	hash = digest(r.ID)
	g.Challenge, g.ResourceID = "first-"+id, r.ID
	sitHistoryInsert(t, db, &r, &g)
	g.Challenge, g.ResourceID, g.CredentialHash = "unused-"+id, "unused-"+id, nil
	sitHistoryInsert(t, db, &g)
}

func TestSITHistoryIdleReadOnly(t *testing.T) {
	db, at := sitHistoryDB(t), now()
	if err := sitHistoryIdle(db, at); err != nil {
		t.Fatal(err)
	}
	sitHistoryFixture(t, db, at, "one", hcoToolkitBrand, false)
	sitHistoryFixture(t, db, at, "two", "other-brand", false)
	sitHistoryFixture(t, db, at, "closed", anfToolkitBrand, true)
	sitHistoryFixture(t, db, at, "another", anfToolkitBrand, true)
	sitHistoryInsert(t, db, &AccountLock{AccountRef: "shop-one", ExecutionID: "one", Fence: 4},
		&AccountLock{AccountRef: "shop-two", ExecutionID: "two", Fence: 4})
	key := digest("committed")
	sitHistoryInsert(t, db, &Execution{ID: "queued", State: "QUEUED"}, &Execution{ID: "scheduled", State: "SCHEDULED"},
		&OperationEmployeeGate{EmployeeID: "owner", Generation: 2, OperationIDHash: &key},
		&OperationReceipt{EmployeeID: "owner", Generation: 2, OperationIDHash: key, State: receiptCommitted, AcknowledgementState: receiptUnacknowledged},
		&TaskNotification{ID: "notice", ExecutionID: "one", Status: "PENDING"})
	if err := db.Exec("PRAGMA query_only = ON").Error; err != nil {
		t.Fatal(err)
	}
	if err := sitHistoryIdle(db, at); err != nil {
		t.Fatal(err)
	}
}

func TestSITHistoryIdleRejectsUnsafe(t *testing.T) {
	db, at := sitHistoryDB(t), now()
	sitHistoryFixture(t, db, at, "one", hcoToolkitBrand, false)
	sitHistoryFixture(t, db, at, "closed", anfToolkitBrand, true)
	sitHistoryInsert(t, db, &AccountLock{AccountRef: "shop-one", ExecutionID: "one", Fence: 4})
	if err := sitHistoryIdle(db, at); err != nil {
		t.Fatal(err)
	}
	future, key := at.Add(time.Hour), digest("attempt")
	sitHistoryInsert(t, db, &Execution{ID: "closing", State: "FAILED", ResourceID: "worker", ClosureState: "REVIEW_REQUIRED"})
	for _, c := range []struct {
		name string
		row  any
		want error
	}{
		{"upload", &FileUploadIntent{Slot: 1, StorageKey: "file"}, errSITHistoryUpload},
		{"sending", &TaskNotification{ID: "notice", Status: "CLAIMED"}, errSITHistoryNotify},
		{"gate-without-receipt", &OperationEmployeeGate{EmployeeID: "operator", OperationIDHash: &key}, errSITHistoryOperation},
		{"unconfirmed", &OperationReceipt{OperationIDHash: key, State: receiptUnknown}, errSITHistoryOperation},
		{"pending", &OperationReceipt{OperationIDHash: key, State: receiptPending}, errSITHistoryOperation},
		{"active", &Execution{ID: "active", State: "RUNNING"}, errSITHistoryExecution},
		{"closing-lease", &Execution{ID: "cancel", State: "CANCELLED", ResourceID: "worker2", LeaseExpiresAt: &future}, errSITHistoryExecution},
		{"closing-grant", &reviewSessionGrant{Challenge: "closing", ExecutionID: "closing", ResourceID: "worker", CredentialHash: &key, ExpiresAt: future}, errSITHistoryGrant},
		{"future-state", &Execution{ID: "new", State: "UNRECOGNIZED"}, errSITHistoryExecution},
		{"conflicting-resource", &Execution{ID: "extra", State: "FAILED", ResourceID: "old-one"}, errSITHistoryResource},
		{"foreign-grant", &reviewSessionGrant{Challenge: "foreign", ResourceID: "old-one", ExecutionID: "other"}, errSITHistoryResource},
		{"unverified-unknown", &Execution{ID: "other", State: "OUTCOME_UNKNOWN"}, errSITHistoryUnknown},
	} {
		t.Run(c.name, func(t *testing.T) {
			tx := db.Begin()
			defer tx.Rollback()
			sitHistoryInsert(t, tx, c.row)
			if err := sitHistoryIdle(tx, at); err != c.want {
				t.Fatalf("got %v, want %v", err, c.want)
			}
		})
	}
	for _, c := range []struct {
		name  string
		model any
		field string
		value any
		want  error
	}{
		{"lease", &Execution{ID: "one"}, "lease_expires_at", future, errSITHistoryUnknown},
		{"lifetime", &Execution{ID: "one"}, "expires_at", at, errSITHistoryUnknown},
		{"wrong-closure", &Execution{ID: "one"}, "closure_state", "", errSITHistoryUnknown},
		{"result", &Execution{ID: "one"}, "result_ref", "result", errSITHistoryUnknown},
		{"binding", &serviceTaskBinding{ID: bindingID("service", "task-one")}, "expires_at", future, errSITHistoryBinding},
		{"first-valid", &reviewSessionGrant{Challenge: "first-one"}, "expires_at", future, errSITHistoryGrant},
		{"unused-valid", &reviewSessionGrant{Challenge: "unused-one"}, "redeem_by", future, errSITHistoryGrant},
		{"wrong-owner", &reviewSessionGrant{Challenge: "first-one"}, "employee_id", "other", errSITHistoryGrant},
		{"not-redeemed", &reviewSessionGrant{Challenge: "claimed-one"}, "credential_hash", nil, errSITHistoryGrant},
		{"late-heartbeat", &Resource{ID: "old-one"}, "last_heartbeat", at, errSITHistoryResource},
		{"claimed-ready", &Resource{ID: "last-one"}, "state", "READY", errSITHistoryResource},
		{"old-owner", &Resource{ID: "old-one"}, "owner_subject", "other", errSITHistoryResource},
		{"freeze-modified", &Execution{ID: "closed"}, "revision", 10, errSITHistoryFreeze},
		{"freeze-marker", &IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, "closed")}, "owner", "other", errSITHistoryFreeze},
	} {
		t.Run(c.name, func(t *testing.T) {
			tx := db.Begin()
			defer tx.Rollback()
			if q := tx.Model(c.model).Update(c.field, c.value); q.Error != nil || q.RowsAffected != 1 {
				t.Fatal("fixture", q.Error)
			}
			if err := sitHistoryIdle(tx, at); err != c.want {
				t.Fatalf("got %v, want %v", err, c.want)
			}
		})
	}
	t.Run("no-grants", func(t *testing.T) {
		tx := db.Begin()
		defer tx.Rollback()
		if q := tx.Where("execution_id = ?", "one").Delete(&reviewSessionGrant{}); q.Error != nil || q.RowsAffected != 3 {
			t.Fatal("fixture", q.Error)
		}
		if err := sitHistoryIdle(tx, at); err != errSITHistoryGrant {
			t.Fatalf("got %v", err)
		}
	})
}
