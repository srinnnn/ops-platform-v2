package core

import (
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"strings"
	"testing"
	"time"
)

func TestBEEBundledSIT127Pair(t *testing.T) {
	c, v := reviewEnrollmentFixture(t)
	five, err := ApprovedReviewEnrollmentPeer(c)
	if err != nil {
		t.Fatal(err)
	}
	next, err := ExpectedHAContract(five, v)
	if err != nil {
		t.Fatal(err)
	}
	prior, err := sit127Predecessor(five, v, next, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	old := RuntimeSourceVersion
	defer func() { RuntimeSourceVersion = old }()
	RuntimeSourceVersion = sit127Prior
	h := *five.HA
	h.SourceVersion = sit127Prior
	five.HA = &h
	want, err := ExpectedHAContract(five, v)
	if err != nil || want != prior {
		t.Fatal("prior mismatch", err)
	}
	if prior.SourceVersion != "62a5b62dc1d7f8d7105dec4ed5c9c66690d8269c" {
		t.Fatal("unexpected SIT 135 predecessor")
	}
	end := time.Date(2026, 12, 17, 15, 0, 0, 0, time.FixedZone("Shanghai", 8*3600))
	at := end.Add(-time.Nanosecond)
	if !sit127Compatible(want, prior, at) || sit127Compatible(want, prior, end) {
		t.Fatal("window")
	}
	want.ConfigDigest = strings.Repeat("c", 64)
	if sit127Compatible(want, prior, at) || sit127Enabled(five) {
		t.Fatal("changed config or unrelated build")
	}
}
func TestBEEBundledSIT127Change(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err = db.AutoMigrate(&HAContract{}, &AuditEvent{}); err != nil {
		t.Fatal(err)
	}
	a := HAContract{ID: "core", SourceVersion: sit127Prior, ConfigDigest: "a"}
	b := a
	b.SourceVersion = strings.Repeat("b", 40)
	b.ConfigDigest = "b"
	if err = db.Create(&a).Error; err != nil {
		t.Fatal(err)
	}
	if err = audit(db, Principal{Kind: "service", Subject: "bee-sit-release"}, "deployment.sit130.renew", "", "", "success", nil); err != nil {
		t.Fatal(err)
	}
	run := func(op string, valid bool, want HAContract) {
		t.Helper()
		err := coreTransaction(db, func(tx *gorm.DB) error {
			var r HAContract
			if e := tx.First(&r).Error; e != nil {
				return e
			}
			_, e := sit127Change(tx, r, a, b, op, sit135FreezePin)
			return e
		})
		var got HAContract
		if (err == nil) != valid || db.First(&got).Error != nil || got != want {
			t.Fatal(op, err)
		}
	}
	run("sit127-check", true, a)
	run("sit127-restore", false, a)
	run("unknown", false, a)
	if err = db.Exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'test'); END").Error; err != nil {
		t.Fatal(err)
	}
	run("sit127-apply", false, a)
	if err = db.Exec("DROP TRIGGER reject_audit").Error; err != nil {
		t.Fatal(err)
	}
	run("sit127-apply", true, b)
	run("sit127-check", true, b)
	if err := audit(db, Principal{Kind: "employee", Subject: "owner"}, "automation.review_recovery.freeze", "", "", "success", nil); err != nil {
		t.Fatal(err)
	}
	run("sit127-restore", false, b)
	if err := db.Where("action=?", "automation.review_recovery.freeze").Delete(&AuditEvent{}).Error; err != nil {
		t.Fatal(err)
	}
	run("sit127-apply", false, b)
	run("sit127-restore", true, a)
	run("sit127-apply", false, a)
	for _, action := range []string{"deployment.sit130.renew", "deployment.sit135.renew", "deployment.sit135.restore"} {
		var n int64
		if err = db.Model(&AuditEvent{}).Where("action = ? AND actor_id = ?", action, "bee-sit-release").Count(&n).Error; err != nil || n != 1 {
			t.Fatal("audit", action, n, err)
		}
	}
}

func TestBEEBundledSIT127CompanyTarget(t *testing.T) {
	if !basePlatformDelivery {
		t.Skip("company build only")
	}
	saved, src := RuntimeSourceVersion, sit127Source
	defer func() { RuntimeSourceVersion, sit127Source = saved, src }()
	RuntimeSourceVersion = strings.Repeat("a", 40)
	sit127Source = RuntimeSourceVersion
	c := bundledBEETestConfig(t)
	if _, err := ApprovedReviewEnrollmentPeer(c); err != nil {
		t.Fatal(err)
	}
	if !sit127Enabled(c) {
		t.Fatal("actual profile not matched")
	}
	c.HA.SourceVersion = sit127Prior
	if sit127Enabled(c) {
		t.Fatal("source guard")
	}
}

func TestBEEBundledSIT131SingleRelease(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err = db.AutoMigrate(&Execution{}, &Resource{}, &AccountLock{}, &serviceTaskBinding{}, &AuditEvent{}, &HAContract{}); err != nil {
		t.Fatal(err)
	}
	a := HAContract{ID: "core", SourceVersion: sit127Prior, ConfigDigest: "a"}
	b := a
	b.SourceVersion = strings.Repeat("b", 40)
	b.ConfigDigest = "b"
	row := sit131Target{ExecutionID: "ex", ResourceID: "res", Binding: "bind", BrandID: "brand", ApplicationID: "p4-export-price-verification", TaskID: "task", AccountRef: "shop", Fence: 1}
	for _, v := range []any{&a, &Execution{ID: "ex", Revision: 11, State: "OUTCOME_UNKNOWN"}, &Resource{ID: "res", Revision: 11, State: "QUARANTINED"}, &AccountLock{AccountRef: "shop", ExecutionID: "ex", Fence: 1}, &AccountLock{AccountRef: "other", ExecutionID: "other", Fence: 1}, &serviceTaskBinding{ID: "bind", ExecutionID: "ex", Revision: 1}} {
		if e := db.Create(v).Error; e != nil {
			t.Fatal(e)
		}
	}
	apply := func(r sit131Target) error {
		return coreTransaction(db, func(tx *gorm.DB) error {
			if err := r.release(tx); err != nil {
				return err
			}
			_, err := sit127Change(tx, a, a, b, "sit127-apply", sit135FreezePin)
			return err
		})
	}
	wrong := row
	wrong.Fence++
	if apply(wrong) == nil {
		t.Fatal("changed fence accepted")
	}
	if db.Exec("CREATE TRIGGER deny BEFORE INSERT ON audit_events WHEN NEW.action='deployment.sit135.renew' BEGIN SELECT RAISE(ABORT,'denied'); END").Error != nil || apply(row) == nil {
		t.Fatal("missing rollback")
	}
	var n int64
	if db.Model(&AuditEvent{}).Count(&n).Error != nil || n != 0 || db.Exec("DROP TRIGGER deny").Error != nil {
		t.Fatal("unexpected audit")
	}
	if err = apply(row); err != nil {
		t.Fatal(err)
	}
	if apply(row) == nil {
		t.Fatal("replayed release")
	}
	if _, err = sit131Maintenance(db, b, a, b, "sit127-restore"); err == nil {
		t.Fatal("restore allowed")
	}
	for _, q := range []string{
		"SELECT count(*) FROM executions WHERE id='ex' AND state='FAILED' AND revision=12 AND closure_state='RECEIVED' AND error_code='REVIEW_INCOMPLETE' AND length(recovery_ref)=64",
		"SELECT count(*) FROM account_locks WHERE account_ref='shop' AND execution_id='' AND fence=1",
		"SELECT count(*) FROM account_locks WHERE account_ref='other' AND execution_id='other'",
		"SELECT count(*) FROM service_task_bindings WHERE id='bind' AND revoked=true AND revision=2",
		"SELECT count(*) FROM resources WHERE id='res' AND state='OFFLINE' AND revision=12",
		"SELECT count(*) FROM audit_events WHERE action='automation.review_recovery.manual_release' AND application_id='p4-export-price-verification'",
		"SELECT count(*) FROM audit_events WHERE action='deployment.sit135.renew'",
	} {
		if err := db.Raw(q).Scan(&n).Error; err != nil || n != 1 {
			t.Fatal(q, err, n)
		}
	}
}

// Only the historical fixture retains the previous one-off release code.
func sit131Maintenance(tx *gorm.DB, actual, prior, next HAContract, op string) (string, error) {
	if op == "sit127-restore" {
		return "", errSIT127
	}
	if actual == prior && (op == "sit127-apply" || op == "sit127-check") {
		var rows []sit131Target
		if err := tx.Raw(sit131Match).Scan(&rows).Error; err != nil || len(rows) != 1 {
			return "", errSIT127
		}
		if op == "sit127-apply" {
			if err := rows[0].release(tx); err != nil {
				return "", err
			}
		}
	}
	return sit127Change(tx, actual, prior, next, op, sit135FreezePin)
}

type sit131Target struct {
	ExecutionID, ResourceID, AccountRef, BrandID, Binding, ApplicationID, TaskID string
	Fence                                                                        int64
}

// Pin execution, task, brand, employee and archived file by a single digest.
// The caller also checks the enrolled database, exact predecessor and build.
const sit131Match = `
SELECT x.id AS execution_id,x.resource_id AS resource_id,x.account_ref,x.fence,x.brand_id,b.id AS binding,b.application_id,b.task_id
 FROM public.executions x
 JOIN public.resources r ON r.id=x.resource_id AND r.employee_id=x.employee_id AND r.owner_subject=x.employee_id
 JOIN public.account_locks l ON l.account_ref=x.account_ref AND l.execution_id=x.id AND l.fence=x.fence
 JOIN public.p4_review_session_grants g ON g.execution_id=x.id AND g.resource_id=r.id AND g.employee_id=x.employee_id AND g.brand_id=x.brand_id
 JOIN public.service_task_bindings b ON b.execution_id=x.id AND b.task_id=g.task_id AND b.employee_id=x.employee_id AND b.brand_id=x.brand_id AND b.application_id=g.application_id
 JOIN public.service_task_workspaces w ON w.task_id=b.task_id AND w.employee_id=x.employee_id
 JOIN public.file_records f ON f.task_id=b.task_id AND f.brand_id=b.brand_id
     AND f.application_id=b.application_id AND f.module_id=b.module_id
     AND f.sha256=w.payload::jsonb->'task'->>'standard_sha256'
 WHERE current_database()='rsc-1zu' AND current_schema()='public'
 AND encode(sha256(convert_to(x.id||'/'||g.task_id||'/'||x.brand_id||'/'||x.employee_id||'/'||
     f.sha256,'UTF8')),'hex')='cb084078626d46ff9ce5379c09f5cc78a6953c384a6bcc1c0d74d8b75dbb3401'
 AND x.kind='EMPLOYEE_AGENT' AND x.source_application='ops-p4-review' AND x.fence=1
 AND x.revision=11 AND x.state='OUTCOME_UNKNOWN' AND x.error_code='LEASE_EXPIRED'
 AND x.lease_expires_at<now() AND x.result_ref='' AND x.closure_state='' AND x.recovery_ref=''
 AND x.account_ref=encode(sha256(convert_to('["'||x.brand_id||'","22"]','UTF8')),'hex')
 AND x.envelope::jsonb->>'target_account_ref'=x.account_ref AND x.envelope::jsonb->>'task_type'='review'
 AND x.envelope::jsonb->>'application_id'=b.application_id AND x.envelope::jsonb->>'task_id'=b.task_id
 AND r.kind='EMPLOYEE_AGENT' AND r.state='QUARANTINED' AND r.revision=11 AND r.generation=1
 AND r.last_heartbeat<now()-interval '3 minutes' AND g.expires_at<now() AND g.redeem_by<now()
 AND b.service_id='ops-business-shared-sit' AND b.module_id='P4' AND b.application_id='p4-export-price-verification'
 AND g.credential_hash IS NOT NULL AND b.expires_at>now()
 AND b.revision=1 AND b.revoked=false AND coalesce(b.report,'')=''
 AND w.revision=6 AND w.summary::jsonb->>'execution_id'=x.id AND w.summary::jsonb->>'shop_id'='22'
 AND w.summary::jsonb->>'state'='UNKNOWN' AND w.summary::jsonb->'collection'->>'state'='NOT_COLLECTED'
 AND w.summary::jsonb->'file_archive'->'inputs'->>'state'='VERIFIED'
 AND w.summary::jsonb->'file_archive'->'output'->>'state'='NOT_STAGED'
 AND w.summary::jsonb->'file_archive'->'output'->>'files'='[]'
 AND w.payload::jsonb->'task'->>'state'='UNKNOWN' AND w.payload::jsonb->'task'->>'execution_id'=x.id

 AND w.payload::jsonb->'task'->>'review_outcome' IS NULL AND w.summary::jsonb->>'review_outcome' IS NULL
 AND NOT EXISTS (SELECT 1 FROM public.file_upload_intents)
 AND (SELECT count(*) FROM public.file_records other WHERE other.task_id=b.task_id)=1
 AND NOT EXISTS (SELECT 1 FROM public.task_notifications n WHERE n.execution_id=x.id)
 AND NOT EXISTS (SELECT 1 FROM public.executions y WHERE y.resource_id=r.id AND y.id<>x.id AND coalesce(y.closure_state,'')<>'RECEIVED')
 FOR UPDATE OF x,r,l,g,b,w,f NOWAIT`

func (t sit131Target) release(tx *gorm.DB) error {
	details := map[string]any{"execution_id": t.ExecutionID, "task_id": t.TaskID, "prior_state": "OUTCOME_UNKNOWN", "revision": 12,
		"reason": "capture_failed_before_export", "mode": "manual_release", "source_version": sit127Source}
	// The read-only input archive and the original unknown workspace remain intact.
	for _, change := range []struct {
		q    string
		args []any
	}{
		{"UPDATE service_task_bindings SET revoked=true, revision=2 WHERE id=? AND execution_id=? AND revision=1 AND revoked=false", []any{t.Binding, t.ExecutionID}},
		{"UPDATE executions SET state='FAILED',error_code=?,closure_state='RECEIVED',revision=12,recovery_ref=? WHERE id=? AND revision=11 AND state='OUTCOME_UNKNOWN'", []any{recoveryIncomplete, digest(details), t.ExecutionID}},
		{"UPDATE account_locks SET execution_id='' WHERE account_ref=? AND execution_id=? AND fence=?", []any{t.AccountRef, t.ExecutionID, t.Fence}},
		{"UPDATE resources SET state='OFFLINE',revision=12 WHERE id=? AND revision=11 AND state='QUARANTINED'", []any{t.ResourceID}},
	} {
		result := tx.Exec(change.q, change.args...)
		if result.Error != nil || result.RowsAffected != 1 {
			return errSIT127
		}
	}
	return audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, "automation.review_recovery.manual_release", t.BrandID, t.ApplicationID, "success", details)
}

func TestBEEBundledSIT135RegistrationOnly(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err = db.AutoMigrate(&HAContract{}, &AuditEvent{}, &AccountLock{}, &Execution{}, &FileUploadIntent{}, &OperationEmployeeGate{}); err != nil {
		t.Fatal(err)
	}
	saved := sit127Source
	defer func() { sit127Source = saved }()
	sit127Source = strings.Repeat("a", 40)
	a := HAContract{ID: "core", SourceVersion: sit127Prior, ConfigDigest: "a"}
	b := a
	b.SourceVersion = sit127Source
	b.ConfigDigest = "b"
	if db.Create(&a).Error != nil || db.Create(&AccountLock{AccountRef: "synthetic", ExecutionID: "active"}).Error != nil {
		t.Fatal("fixture")
	}
	hp, fp := sit135Fixture(t, db)
	run := func(op string, ok bool, want HAContract) {
		t.Helper()
		err := coreTransaction(db, func(tx *gorm.DB) error {
			var actual HAContract
			if err := tx.First(&actual).Error; err != nil {
				return err
			}
			_, err := sit135Registration(tx, actual, a, b, op, hp, fp)
			return err
		})
		var actual HAContract
		if (err == nil) != ok || db.First(&actual).Error != nil || actual != want {
			t.Fatal(op, err)
		}
	}
	run("sit127-check", true, a)
	run("sit127-apply", false, a)
	if db.Model(&AccountLock{}).Where("account_ref=?", "synthetic").Update("execution_id", "").Error != nil {
		t.Fatal("fixture")
	}
	if db.Create(&Execution{ID: "waiting", State: "RUNNING", Revision: 3}).Error != nil {
		t.Fatal("execution")
	}
	run("sit127-apply", false, a)
	if db.Model(&Execution{}).Where("id=?", "waiting").Update("state", "QUEUED").Error != nil {
		t.Fatal("fixture")
	}
	if db.Create(&FileUploadIntent{Slot: 1, StorageKey: "test"}).Error != nil {
		t.Fatal("upload")
	}
	run("sit127-apply", false, a)
	if db.Delete(&FileUploadIntent{}, 1).Error != nil {
		t.Fatal("fixture")
	}
	run("sit127-apply", true, b)
	run("sit127-apply", false, b)
	hash := strings.Repeat("b", 64)
	if err := db.Create(&OperationEmployeeGate{EmployeeID: "test", OperationIDHash: &hash}).Error; err != nil {
		t.Fatal(err)
	}
	run("sit127-restore", false, b)
	if err := db.Model(&OperationEmployeeGate{}).Where("employee_id=?", "test").Update("operation_id_hash", nil).Error; err != nil {
		t.Fatal(err)
	}
	run("sit127-restore", true, a)
	var count int64
	if db.Model(&Execution{}).Where("id=? AND state=? AND revision=?", "waiting", "QUEUED", 3).Count(&count).Error != nil || count != 1 {
		t.Fatal("task changed")
	}
}

func sit135Fixture(t *testing.T, db *gorm.DB) (string, string) {
	t.Helper()
	if err := db.AutoMigrate(&Resource{}, &serviceTaskBinding{}, &reviewSessionGrant{}, &IdempotencyRecord{}); err != nil {
		t.Fatal(err)
	}
	hb := time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)
	expired := now().Add(-time.Hour)
	x := Execution{ID: "unknown", ResourceID: "old", EmployeeID: "operator", BrandID: "partner", Kind: "EMPLOYEE_AGENT", SourceApplication: "ops-p4-review", Revision: 5, ClosureState: "REVIEW_REQUIRED", State: "OUTCOME_UNKNOWN", LeaseExpiresAt: &expired, ExpiresAt: expired, Envelope: map[string]any{"task_id": "task1", "task_type": "review", "application_id": "p4-paired-review"}}
	r := Resource{ID: x.ResourceID, EmployeeID: x.EmployeeID, Kind: x.Kind, State: "QUARANTINED", LastHeartbeat: &hb}
	b := serviceTaskBinding{ID: "one", ExecutionID: x.ID, EmployeeID: x.EmployeeID, ExpiresAt: &expired, SharedTaskScope: SharedTaskScope{BrandID: x.BrandID, ApplicationID: "p4-paired-review", TaskID: "task1", ModuleID: "P4"}}
	y := Execution{ID: "done", EmployeeID: "operator", BrandID: "11111111111111111111111111111111", Revision: 102, State: "FAILED", ClosureState: "RECEIVED", RecoveryRef: strings.Repeat("c", 64), ErrorCode: recoveryIncomplete, Envelope: map[string]any{"task_id": "task2"}}
	e := AuditEvent{ID: "receipt", EventID: "freeze", Action: "automation.review_recovery.freeze", Status: "success", BrandID: y.BrandID, ApplicationID: "p4-paired-review", Details: map[string]any{"execution_id": y.ID, "revision": 101}}
	m := IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, y.ID), Owner: y.ID}
	z := serviceTaskBinding{ID: "two", ExecutionID: y.ID, EmployeeID: y.EmployeeID, ExpiresAt: &expired, SharedTaskScope: SharedTaskScope{BrandID: y.BrandID, ApplicationID: "p4-paired-review", TaskID: "task2", ModuleID: "P4"}}
	for _, v := range []any{&x, &r, &b, &y, &e, &m, &z} {
		if err := db.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
	return digest([]string{x.ID, b.TaskID, x.BrandID, r.ID}), digest([]string{e.ID, e.EventID, e.BrandID, y.ID})
}

func TestBEEBundledSIT135HistoryBound(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err := db.AutoMigrate(&Execution{}, &AuditEvent{}); err != nil {
		t.Fatal(err)
	}
	hp, fp := sit135Fixture(t, db)
	if sit135History(db, sit135HistoryPin, now()) || sit135KnownFreeze(db, sit135FreezePin, true) {
		t.Fatal("unrelated records accepted")
	}
	if !sit135History(db, hp, now()) || !sit135KnownFreeze(db, fp, true) {
		t.Fatal("fixture not matched")
	}
	future := now().Add(time.Hour)
	for _, v := range []any{
		&Execution{ID: "second", State: "OUTCOME_UNKNOWN"},
		&reviewSessionGrant{Challenge: "active", ExecutionID: "unknown", ResourceID: "old", ExpiresAt: future},
		&AuditEvent{ID: "new", EventID: "new", Action: "automation.review_recovery.freeze"},
	} {
		tx := db.Begin()
		if err := tx.Create(v).Error; err != nil {
			t.Fatal(err)
		}
		if sit135History(tx, hp, now()) && sit135KnownFreeze(tx, fp, true) {
			t.Fatal("new record accepted")
		}
		tx.Rollback()
	}
	for _, v := range []struct {
		model any
		field string
		value any
	}{
		{&Execution{ID: "unknown"}, "lease_expires_at", future}, {&Execution{ID: "unknown"}, "revision", 6},
		{&Execution{ID: "unknown"}, "closure_state", "CLEANUP_PENDING"}, {&Resource{ID: "old"}, "last_heartbeat", now()},
		{&serviceTaskBinding{ID: "one"}, "expires_at", future}, {&Execution{ID: "done"}, "revision", 103},
		{&AuditEvent{ID: "receipt"}, "event_id", "other"}, {&IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, "done")}, "owner", "changed"},
	} {
		tx := db.Begin()
		if tx.Model(v.model).Update(v.field, v.value).RowsAffected != 1 {
			t.Fatal("fixture", v.field)
		}
		if sit135History(tx, hp, now()) && sit135KnownFreeze(tx, fp, true) {
			t.Fatal(v.field)
		}
		tx.Rollback()
	}
}
