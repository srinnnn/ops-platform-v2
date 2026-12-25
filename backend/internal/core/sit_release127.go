package core

import (
	"context"
	"errors"
	"gorm.io/gorm"
	"time"
)

// Set only by the Shanghai SIT build for this approved change.
var sit127Source string

const sit127Prior = "62a5b62dc1d7f8d7105dec4ed5c9c66690d8269c"
const sit127Action = "deployment.sit135.renew"
const sit127Undo = "deployment.sit135.restore"

var errSIT127 = errors.New("SIT127_CONTRACT_REFUSED")

func sit127Deadline() time.Time { return time.Date(2026, 12, 17, 7, 0, 0, 0, time.UTC) }
func sit127Window(t time.Time) bool {
	return t.Before(sit127Deadline())
}

func sit127Enabled(c Config) bool {
	if !basePlatformDelivery || c.Mode != "production" || c.HA == nil ||
		c.HA.ExpectedDatabaseFingerprint != sitWorkspaceDBFingerprint || c.HA.SourceVersion != sit127Source ||
		!fullGitSHA.MatchString(sit127Source) || sit127Source == sit127Prior || RuntimeSourceVersion != sit127Source ||
		c.SharedWorkload == nil || len(c.SharedWorkload.WorkspaceScopes) != 5 {
		return false
	}
	_, err := ApprovedReviewEnrollmentPeer(c)
	return err == nil
}

func sit127Predecessor(c Config, v SecretStore, next HAContract, keys, auditKeys map[string][]byte) (HAContract, error) {
	return withWorkloadConfigDigest(c, v, contractAtSource(c.withDefaults(), next, sit127Prior, keys, auditKeys))
}

// A serving process never writes the enrollment. Both configurations must
// include exactly the same secrets, storage, business scopes and database.
func sit127Compatible(actual, prior HAContract, t time.Time) bool {
	return prior.ID == "core" && prior.SourceVersion == sit127Prior && actual == prior && sit127Window(t)
}

func sit127Change(tx *gorm.DB, actual, prior, next HAContract, op, freezePin string) (string, error) {
	if actual != prior && actual != next {
		return "", errSIT127
	}
	if op == "sit127-check" {
		if actual == next {
			return "SIT127_CURRENT", nil
		}
		return "SIT127_PREVIOUS", nil
	}
	from, to, action := prior, next, sit127Action
	if op == "sit127-restore" {
		// The pinned predecessor already enforces the identified PRIMARY freeze.
		// Never restore over a new freeze, even from another scope.
		if !sit135KnownFreeze(tx, freezePin, false) {
			return "", errSIT127
		}
		from, to, action = next, prior, sit127Undo
	} else if op != "sit127-apply" {
		return "", errSIT127
	}
	if actual != from {
		return "", errSIT127
	}
	var applied, restored int64
	if err := tx.Model(&AuditEvent{}).Where("action = ? AND actor_id = ?", sit127Action, "bee-sit-release").Count(&applied).Error; err != nil {
		return "", err
	}
	if err := tx.Model(&AuditEvent{}).Where("action = ? AND actor_id = ?", sit127Undo, "bee-sit-release").Count(&restored).Error; err != nil {
		return "", err
	}
	if restored != 0 || (action == sit127Action && applied != 0) || (action == sit127Undo && applied != 1) {
		return "", errSIT127
	}
	change := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", "core", from.SourceVersion, from.ConfigDigest).
		Updates(map[string]any{"source_version": to.SourceVersion, "config_digest": to.ConfigDigest})
	if change.Error != nil || change.RowsAffected != 1 {
		return "", errSIT127
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, action, "", "", "success", map[string]any{"prior_source_version": from.SourceVersion, "source_version": to.SourceVersion}); err != nil {
		return "", err
	}
	var read HAContract
	if err := tx.First(&read, "id = ?", "core").Error; err != nil || read != to {
		return "", errSIT127
	}
	return "SIT127_CHANGED_VERIFY_SEPARATELY", nil
}

// RunSIT127 is a separate operator job. Caller uses a fresh process for readback.
func RunSIT127(c Config, db *gorm.DB, v SecretStore, op, source string) (string, error) {
	c = c.withDefaults()
	if !sit127Enabled(c) || source != sit127Source || db.Dialector.Name() != "postgres" || !sit127Window(time.Now()) {
		return "", errSIT127
	}
	keys, err := loadUACDomainAccountKeys(c, v)
	if err != nil {
		return "", err
	}
	auditKeys, err := configuredAuditCursorKeys(c, v, keys)
	if err != nil {
		return "", err
	}
	next, err := expectedHAContract(c, v, keys, auditKeys)
	if err != nil {
		return "", err
	}
	prior, err := sit127Predecessor(c, v, next, keys, auditKeys)
	if err != nil {
		return "", err
	}
	var result string
	ctx, cancel := context.WithDeadline(db.Statement.Context, sit127Deadline())
	defer cancel()
	err = coreTransaction(db.WithContext(ctx), func(tx *gorm.DB) error {
		var ok bool
		if err := tx.Raw("SELECT current_database() = ? AND current_schema() = 'public'", sitWorkspaceDB).Scan(&ok).Error; err != nil || !ok {
			return errSIT127
		}
		if err := tx.Exec("SET LOCAL search_path = public").Error; err != nil {
			return err
		}
		if err := tx.Exec("SELECT pg_advisory_xact_lock(?)", postgresMigrationLock).Error; err != nil {
			return err
		}
		if err := checkBindingEnrollment(c, tx); err != nil {
			return err
		}
		if err := checkDeploymentSchema(c, tx, next.SchemaVersion == FieldDictionarySchemaVersion); err != nil {
			return err
		}
		if err := lock(tx).First(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
			return err
		}
		if c.UACDomainAccountMapping {
			if err := validateStoredUACDomainAccountKeys(tx, keys); err != nil {
				return err
			}
		}
		if ready, e := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema); e != nil || !ready {
			return errSIT127
		}
		var actual HAContract
		if err := lock(tx).First(&actual, "id = ?", "core").Error; err != nil {
			return err
		}
		if !sit127Window(time.Now()) {
			return errSIT127
		}
		var e error
		result, e = sit135Registration(tx, actual, prior, next, op, sit135HistoryPin, sit135FreezePin)
		if !sit127Window(time.Now()) {
			return errSIT127
		}
		return e
	})
	if err != nil {
		return "", err
	}
	return result, nil
}

// Historical event identities remain in the company deployment repository.
// Empty pins cannot match an event digest in the shared source tree.
const sit135HistoryPin = ""
const sit135FreezePin = ""

func sit135KnownFreeze(tx *gorm.DB, pin string, required bool) bool {
	var events []AuditEvent
	if tx.Where("action = ?", "automation.review_recovery.freeze").Limit(2).Find(&events).Error != nil {
		return false
	}
	if len(events) == 0 {
		return !required
	}
	if len(events) != 1 {
		return false
	}
	e := events[0]
	id := mapString(e.Details, "execution_id")
	if e.Status != "success" || e.ApplicationID != reviewProfiles["primary"].ApplicationID ||
		digest([]string{e.ID, e.EventID, e.BrandID, id}) != pin || e.Details["revision"] != float64(101) {
		return false
	}
	var ex Execution
	if tx.Take(&ex, "id = ? AND brand_id = ?", id, e.BrandID).Error != nil || ex.Revision != 102 ||
		ex.State != "FAILED" || ex.ClosureState != "RECEIVED" || ex.ErrorCode != recoveryIncomplete || !validSHA256(ex.RecoveryRef) {
		return false
	}
	var binds []serviceTaskBinding
	if tx.Where("execution_id = ?", id).Limit(2).Find(&binds).Error != nil || len(binds) != 1 {
		return false
	}
	b := binds[0]
	if b.BrandID != e.BrandID || b.TaskID != mapString(ex.Envelope, "task_id") || b.EmployeeID != ex.EmployeeID {
		return false
	}
	frozen, err := reviewWriteFrozen(tx, b)
	return err == nil && frozen
}

func sit135History(tx *gorm.DB, pin string, at time.Time) bool {
	var unknown []Execution
	if tx.Where("state = ?", "OUTCOME_UNKNOWN").Limit(2).Find(&unknown).Error != nil || len(unknown) != 1 {
		return false
	}
	x := unknown[0]
	task := mapString(x.Envelope, "task_id")
	if digest([]string{x.ID, task, x.BrandID, x.ResourceID}) != pin || x.Revision != 5 || x.ClosureState != "REVIEW_REQUIRED" ||
		x.Kind != "EMPLOYEE_AGENT" || x.SourceApplication != "ops-p4-review" || mapString(x.Envelope, "application_id") != reviewProfiles["primary"].ApplicationID ||
		mapString(x.Envelope, "task_type") != "review" || x.ResultRef != "" || x.RecoveryRef != "" ||
		x.LeaseExpiresAt == nil || x.LeaseExpiresAt.IsZero() || !x.LeaseExpiresAt.Before(at) || x.ExpiresAt.IsZero() || !x.ExpiresAt.Before(at) {
		return false
	}
	var r Resource
	if tx.Take(&r, "id = ?", x.ResourceID).Error != nil || r.EmployeeID != x.EmployeeID || r.Kind != x.Kind ||
		r.LastHeartbeat == nil || !r.LastHeartbeat.Equal(time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)) ||
		!contains([]string{"QUARANTINED", "OFFLINE", "REVOKED"}, r.State) {
		return false
	}
	var grants []reviewSessionGrant
	if tx.Where("execution_id = ? OR resource_id = ?", x.ID, x.ResourceID).Find(&grants).Error != nil {
		return false
	}
	for _, g := range grants {
		if g.ExecutionID != x.ID || g.ResourceID != x.ResourceID || g.EmployeeID != x.EmployeeID || g.TaskID != task || g.BrandID != x.BrandID || g.ApplicationID != reviewProfiles["primary"].ApplicationID ||
			g.ExpiresAt.IsZero() || !g.ExpiresAt.Before(at) || g.RedeemBy.IsZero() || !g.RedeemBy.Before(at) {
			return false
		}
	}
	var binds []serviceTaskBinding
	if tx.Where("execution_id = ?", x.ID).Limit(2).Find(&binds).Error != nil || len(binds) != 1 {
		return false
	}
	b := binds[0]
	return b.TaskID == task && b.BrandID == x.BrandID && b.EmployeeID == x.EmployeeID && b.ModuleID == "P4" && b.ApplicationID == reviewProfiles["primary"].ApplicationID &&
		(b.Revoked || b.ExpiresAt != nil && !b.ExpiresAt.IsZero() && b.ExpiresAt.Before(at))
}

// The dry check and the write use the same snapshot rules. Neither reconciles
// a historical outcome, drops a freeze, nor writes an execution or lock.
func sit135Registration(tx *gorm.DB, actual, prior, next HAContract, op, historyPin, freezePin string) (string, error) {
	if prior.SourceVersion != sit127Prior || next.SourceVersion != sit127Source || !fullGitSHA.MatchString(sit127Source) || next.SourceVersion == prior.SourceVersion {
		return "", errSIT127
	}
	if op == "sit127-check" && actual != prior {
		return sit127Change(tx, actual, prior, next, op, freezePin)
	}
	if tx.Dialector.Name() == "postgres" {
		if err := tx.Exec("LOCK TABLE public.executions, public.account_locks, public.file_upload_intents, public.operation_employee_gates, public.resources, public.p4_review_session_grants, public.service_task_bindings, public.idempotency_records, public.audit_events, public.service_task_workspaces IN EXCLUSIVE MODE NOWAIT").Error; err != nil {
			return "", errSIT127
		}
	}
	blocked := ""
	switch {
	case !sit135Quiet(tx):
		blocked = "BUSY"
	case !sit135History(tx, historyPin, now()):
		blocked = "HISTORY"
	case !sit135KnownFreeze(tx, freezePin, true):
		blocked = "FREEZE"
	}
	if blocked != "" {
		if op == "sit127-check" && actual == prior {
			return "SIT127_PREVIOUS_BLOCKED_" + blocked, nil
		}
		return "", errSIT127
	}
	return sit127Change(tx, actual, prior, next, op, freezePin)
}

func sit135Quiet(tx *gorm.DB) bool {
	var active int64

	if err := tx.Model(&FileUploadIntent{}).Count(&active).Error; err != nil || active != 0 {
		return false
	}
	if err := tx.Model(&OperationEmployeeGate{}).Where("operation_id_hash IS NOT NULL").Count(&active).Error; err != nil || active != 0 {
		return false
	}
	if err := tx.Model(&AccountLock{}).Where("execution_id <> ?", "").Count(&active).Error; err != nil || active != 0 {
		return false
	}
	if err := tx.Model(&Execution{}).Where("state IN ?", []string{"CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "CANCEL_REQUESTED", "CLEANUP_PENDING"}).Count(&active).Error; err != nil || active != 0 {
		return false
	}
	return true
}
