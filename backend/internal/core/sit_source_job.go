package core

import (
	"context"
	"errors"
	"gorm.io/gorm"
	"strings"
	"time"
)

// Supplied by the main-branch build. It does not enable the former incident
// recovery commands, which have their own separate, expiring authorization.
var sitReleaseSource string

type sitReleaseRequest struct {
	prior, target, direction string
	grant                    sitSourceGrant
}

func parseSITRelease(raw, command, source string, at time.Time) (sitReleaseRequest, error) {
	var q sitReleaseRequest
	bad := errors.New("SIT_SOURCE_SCOPE")
	if len(raw) > 768 || at.IsZero() || !fullGitSHA.MatchString(source) {
		return q, bad
	}
	marker, body, ok := strings.Cut(raw, "|")
	a, b := strings.Split(marker, "@"), strings.Split(body, ",")
	if !ok || strings.Contains(body, "|") || len(a) != 3 || len(b) != 7 || b[0] != "source-v2" || a[0] != source || a[1] != sitWorkspaceDBFingerprint ||
		(b[1] != "apply" && b[1] != "restore") || !fullGitSHA.MatchString(b[3]) || b[3] == source || b[3] == sitNASPredecessorSource {
		return q, bad
	}
	until, err := time.Parse(time.RFC3339, a[2])
	if err != nil || !at.Before(until) || until.After(at.Add(time.Hour)) {
		return q, bad
	}
	op, ok := strings.CutPrefix(command, "sit127-")
	if !ok || (op != "check" && op != b[1]) {
		return q, bad
	}
	q = sitReleaseRequest{prior: b[3], target: a[0], direction: b[1], grant: sitSourceGrant{
		ReleaseID: b[2], PreviousEventID: b[6], PriorImage: b[4], NextImage: b[5], Operation: op, ExpiresAt: until,
	}}
	return q, nil
}

// This runs only in an independent operator process for the approved release.
// The normal service and all business handlers retain exact HA validation.
func RunSITSourceJob(c Config, db *gorm.DB, v SecretStore, command, source, request string) (string, error) {
	c = c.withDefaults()
	denied := errors.New("SIT_SOURCE_NOT_CONFIRMED")
	q, err := parseSITRelease(request, command, source, time.Now())
	if err != nil || !basePlatformDelivery || sitReleaseSource != source || RuntimeSourceVersion != source ||
		c.Mode != "production" || c.HA == nil || c.HA.SourceVersion != source || c.HA.DeploymentEnvironment != "sit" ||
		c.HA.ClusterID != sitWorkspaceCluster || c.HA.ExpectedDatabaseFingerprint != sitWorkspaceDBFingerprint ||
		c.DatabaseDriver != "postgres" || db == nil || db.Dialector.Name() != "postgres" || v == nil ||
		c.SecretProvider == nil || c.SecretProvider.Type != "bee-env" || c.SharedWorkload == nil ||
		len(c.SharedWorkload.WorkspaceScopes) != 5 || !c.PortableReviewSessions {
		return "SIT_SOURCE_SCOPE", denied
	}
	if _, err = ApprovedReviewEnrollmentPeer(c); err != nil {
		return "SIT_SOURCE_SCOPE", denied
	}
	keys, err := loadUACDomainAccountKeys(c, v)
	if err != nil {
		return "SIT_SOURCE_CONTRACT", denied
	}
	auditKeys, err := configuredAuditCursorKeys(c, v, keys)
	if err != nil {
		return "SIT_SOURCE_CONTRACT", denied
	}
	next, err := expectedHAContract(c, v, keys, auditKeys)
	if err != nil {
		return "SIT_SOURCE_CONTRACT", denied
	}
	prior, err := withWorkloadConfigDigest(c, v, contractAtSource(c, next, q.prior, keys, auditKeys))
	if err != nil || !q.grant.valid(prior, next) {
		return "SIT_SOURCE_CONTRACT", denied
	}
	ctx, cancel := context.WithDeadline(db.Statement.Context, q.grant.ExpiresAt)
	defer cancel()
	reason := "SIT_SOURCE_PREFLIGHT"
	var result string
	err = coreTransaction(db.WithContext(ctx), func(tx *gorm.DB) error {
		var ok bool
		if tx.Raw("SELECT current_database() = ? AND current_schema() = 'public'", sitWorkspaceDB).Scan(&ok).Error != nil || !ok {
			return denied
		}
		if tx.Exec("SET LOCAL search_path = public").Error != nil || tx.Exec("SELECT pg_advisory_xact_lock(?)", postgresMigrationLock).Error != nil {
			return denied
		}
		if checkBindingEnrollment(c, tx) != nil || checkDeploymentSchema(c, tx, next.SchemaVersion == FieldDictionarySchemaVersion) != nil ||
			lock(tx).First(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error != nil {
			return denied
		}
		if c.UACDomainAccountMapping && validateStoredUACDomainAccountKeys(tx, keys) != nil {
			return denied
		}
		if ready, e := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema); e != nil || !ready {
			return denied
		}
		reason = "SIT_SOURCE_CONTRACT"
		read := q.grant
		read.Operation = "check"
		state, e := sitSourceTransition(tx, prior, next, read)
		if e != nil {
			return denied
		}
		if state == "SIT_SOURCE_CURRENT" && q.direction == "apply" || state == "SIT_SOURCE_RESTORED" && q.direction == "restore" {
			result = state
			return nil
		}
		if state == "SIT_SOURCE_PREVIOUS" && q.direction != "apply" || state == "SIT_SOURCE_RESTORED" {
			return denied
		}
		reason = "SIT_SOURCE_BUSY"
		if tx.Exec("LOCK TABLE public.executions, public.resources, public.account_locks, public.file_upload_intents, public.operation_employee_gates, public.operation_receipts, public.task_notifications, public.p4_review_session_grants, public.service_task_bindings, public.service_task_workspaces, public.idempotency_records, public.audit_events IN EXCLUSIVE MODE NOWAIT").Error != nil {
			return denied
		}
		if e := sitHistoryIdle(tx, now()); e != nil {
			reason = e.Error()
			return denied
		}
		reason = "SIT_SOURCE_NOT_CONFIRMED"
		result, e = sitSourceTransition(tx, prior, next, q.grant)
		if e != nil || !time.Now().Before(q.grant.ExpiresAt) {
			return denied
		}
		return nil
	})
	if err != nil {
		return reason, denied
	}
	return result, nil
}
