package core

import (
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
)

// The caller authenticates the deployment and passes the same forward pair
// and grant for verification and restoration. Only Operation changes.
type sitSourceGrant struct {
	ReleaseID, PreviousEventID string
	PriorImage, NextImage      string
	Operation                  string
	ExpiresAt                  time.Time
}

const (
	sitSourceApply   = "deployment.sit_source.apply"
	sitSourceRestore = "deployment.sit_source.restore"
	sitSourceActor   = "bee-sit-release"
)

var errSITSourceTransition = errors.New("SIT_SOURCE_TRANSITION_REFUSED")

func sitSourceEventID(releaseID, operation string) string {
	return digest([]string{"ops-core/sit-source/v1", releaseID, operation})
}

func (g sitSourceGrant) valid(prior, next HAContract) bool {
	image := func(s string) bool {
		sum, ok := strings.CutPrefix(s, "sha256:")
		return ok && validSHA256(sum)
	}
	unchanged := next
	unchanged.SourceVersion, unchanged.ConfigDigest = prior.SourceVersion, prior.ConfigDigest
	return prior == unchanged && prior.ID == "core" && prior.ClusterID == sitWorkspaceCluster &&
		prior.DatabaseFingerprint == sitWorkspaceDBFingerprint && prior.SchemaVersion != "" &&
		validSHA256(prior.SigningFingerprint) && validSHA256(prior.EncryptionFingerprint) &&
		fullGitSHA.MatchString(prior.SourceVersion) && fullGitSHA.MatchString(next.SourceVersion) &&
		prior.SourceVersion != next.SourceVersion && validSHA256(prior.ConfigDigest) &&
		validSHA256(next.ConfigDigest) && prior.ConfigDigest != next.ConfigDigest &&
		validID(g.ReleaseID) && (g.PreviousEventID == "" || validSHA256(g.PreviousEventID)) &&
		image(g.PriorImage) && image(g.NextImage) && g.PriorImage != g.NextImage &&
		(g.Operation == "check" || g.Operation == "apply" || g.Operation == "restore") &&
		time.Now().Before(g.ExpiresAt)
}

// The HA row lock serializes writers. Each new event must sort strictly
// after the previous one, even when a rollout changes hosts.
func sitSourceHead(tx *gorm.DB) (AuditEvent, error) {
	var head AuditEvent
	read := tx.Where("source = ? AND action IN ?", "ops-core", []string{sitSourceApply, sitSourceRestore}).
		Order("received_at DESC").Limit(1).Find(&head)
	if read.Error != nil || read.RowsAffected == 0 {
		return AuditEvent{}, read.Error
	}
	op := strings.TrimPrefix(head.Action, "deployment.sit_source.")
	if head.ActorID != sitSourceActor || head.Category != "MANAGEMENT" || head.Status != "success" ||
		head.ReceivedAt.IsZero() || head.ContentHash != digest(head.Details) ||
		head.EventID != sitSourceEventID(mapString(head.Details, "release_id"), op) {
		return AuditEvent{}, errSITSourceTransition
	}
	return head, nil
}

func (g sitSourceGrant) event(prior, next HAContract, op string) AuditEvent {
	action, parent := sitSourceApply, g.PreviousEventID
	before, after := g.PriorImage, g.NextImage
	if op == "restore" {
		action, parent = sitSourceRestore, sitSourceEventID(g.ReleaseID, "apply")
		prior, next = next, prior
		before, after = after, before
	}
	details := map[string]any{
		"release_id": g.ReleaseID, "previous_event_id": g.PreviousEventID,
		"expires_at": g.ExpiresAt.UTC().Format(time.RFC3339Nano), "parent_event_id": parent,
		"prior_source_version": prior.SourceVersion, "source_version": next.SourceVersion,
		"prior_config_digest": prior.ConfigDigest, "config_digest": next.ConfigDigest,
		"prior_image": before, "image": after,
	}
	return AuditEvent{Source: "ops-core", EventID: sitSourceEventID(g.ReleaseID, op), ActorID: sitSourceActor,
		Category: "MANAGEMENT", Action: action, Status: "success",
		Details: details, ContentHash: digest(details)}
}

// The caller holds the migration and workload locks and rolls back on any
// error. No application process is allowed to advance the enrollment.
func sitSourceTransition(tx *gorm.DB, prior, next HAContract, grant sitSourceGrant) (string, error) {
	if tx == nil || tx.Statement == nil || !grant.valid(prior, next) {
		return "", errSITSourceTransition
	}
	if _, ok := tx.Statement.ConnPool.(gorm.TxCommitter); !ok {
		return "", errSITSourceTransition
	}
	var actual HAContract
	if err := lock(tx).Take(&actual, "id = ?", "core").Error; err != nil {
		return "", err
	}
	head, err := sitSourceHead(tx)
	if err != nil {
		return "", err
	}
	if !time.Now().Before(grant.ExpiresAt) {
		return "", errSITSourceTransition
	}
	apply, restore := grant.event(prior, next, "apply"), grant.event(prior, next, "restore")
	from, to, event := prior, next, apply
	switch head.EventID {
	case restore.EventID:
		if actual != prior || head.ContentHash != restore.ContentHash || grant.Operation == "apply" {
			return "", errSITSourceTransition
		}
		return "SIT_SOURCE_RESTORED", nil
	case apply.EventID:
		if actual != next || head.ContentHash != apply.ContentHash {
			return "", errSITSourceTransition
		}
		if grant.Operation != "restore" {
			return "SIT_SOURCE_CURRENT", nil
		}
		from, to, event = next, prior, restore
	default:
		// The predecessor may have the same SHA again after a rollback.
		// Bind the approval to the last receipt, including on the first use.
		if head.EventID != "" && (mapString(head.Details, "image") != grant.PriorImage || mapString(head.Details, "source_version") != prior.SourceVersion || mapString(head.Details, "config_digest") != prior.ConfigDigest) {
			return "", errSITSourceTransition
		}
		if actual != prior || head.EventID != grant.PreviousEventID || grant.Operation == "restore" {
			return "", errSITSourceTransition
		}
		var used int64
		if err := tx.Model(&AuditEvent{}).Where("source = ? AND event_id IN ?", "ops-core",
			[]string{apply.EventID, restore.EventID}).Count(&used).Error; err != nil || used != 0 {
			return "", errSITSourceTransition
		}
		if grant.Operation == "check" {
			return "SIT_SOURCE_PREVIOUS", nil
		}
	}
	at := now()
	if !at.After(head.ReceivedAt) || !at.Before(grant.ExpiresAt) {
		return "", errSITSourceTransition
	}
	change := tx.Model(&HAContract{}).Where(&from).
		Updates(map[string]any{"source_version": to.SourceVersion, "config_digest": to.ConfigDigest})
	if change.Error != nil || change.RowsAffected != 1 {
		return "", errSITSourceTransition
	}
	event.ID, event.OccurredAt, event.ReceivedAt = newID(), at, at
	if err := tx.Create(&event).Error; err != nil {
		return "", err
	}
	var live HAContract
	receipt, err := sitSourceHead(tx)
	if err != nil || receipt.ID != event.ID || receipt.ContentHash != event.ContentHash ||
		tx.Take(&live, "id = ?", "core").Error != nil || live != to || !time.Now().Before(grant.ExpiresAt) {
		return "", errSITSourceTransition
	}
	return "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY", nil
}
