package core

import (
	"crypto/sha512"
	"encoding/hex"
	"os"
	"strings"
	"time"

	"github.com/srinnnn/ops-core/internal/stopproof"
	"gorm.io/gorm"
)

// Additional, incident-bound authorization on top of recoveryTarget. Neither
// the browser nor the employee agent supplies a trust anchor or cleanup verdict.
func incidentEnv() string {
	return "OPS_" + reviewProfiles["primary"].Code + "_RECOVERY_CLEANUP_SEED"
}
func recoveryNamespace() string {
	return strings.ToLower(reviewProfiles["primary"].Code)
}

func (a *App) incidentKeys(ex Execution, p Principal) *stopproof.Pair {
	if recoveryNamespace() == "" || ex.BrandID != reviewProfiles["primary"].BrandID || mapString(ex.Envelope, "application_id") != reviewProfiles["primary"].ApplicationID || p.Kind != "employee" || p.EmployeeID != ex.EmployeeID {
		return nil
	}
	if a.Config.Mode != "test" && (!basePlatformDelivery || a.Config.HA == nil || a.Config.HA.ExpectedDatabaseFingerprint != sitWorkspaceDBFingerprint || RuntimeSourceVersion == "" || a.Config.HA.SourceVersion != RuntimeSourceVersion) {
		return nil
	}
	return stopproof.Parse(os.Getenv(incidentEnv()), mapString(ex.Envelope, "task_id"), ex.ID)
}

func verifyObservedStop(key []byte, s SignedReviewEvidence, last time.Time) bool {
	h := sha512.Sum512(mustJSON(s.Evidence))
	msg := stopproof.BoundMessage(s.Evidence.Task, s.Evidence.Execution, last, s.Evidence.ObservedAt, h[:])
	return recoveryNamespace() != "" && stopproof.CheckStop(key, msg, s.Signature, "ops."+recoveryNamespace()+".stop.v1")
}
func stopObservation(ex Execution, res Resource, at time.Time) ReviewRecoveryEvidence {
	return ReviewRecoveryEvidence{Version: "P4_FAULT_V1", Kind: "STOP", Cluster: sitWorkspaceCluster, Brand: ex.BrandID, Application: reviewProfiles["primary"].ApplicationID, Account: ex.AccountRef, Employee: ex.EmployeeID, Task: mapString(ex.Envelope, "task_id"), Execution: ex.ID, Resource: res.ID, Lease: ex.LeaseID, Generation: res.Generation, Fence: ex.Fence, ObservedAt: at, ProcessStopped: true, ChannelClosed: true}
}

func (a *App) stopChallenge(db *gorm.DB, p Principal, ex Execution, res Resource, blocker string) (any, error) {
	if a.incidentKeys(ex, p) == nil || ex.State != "OUTCOME_UNKNOWN" {
		return nil, fail(recoveryUnavailable, 503)
	}
	if (blocker != "" && blocker != recoveryUnavailable) || res.State != "QUARANTINED" || res.LastHeartbeat == nil {
		return nil, fail(recoveryBusy, 409)
	}
	var b serviceTaskBinding
	if err := db.Take(&b, "execution_id = ? AND revoked = ?", ex.ID, false).Error; err != nil {
		return nil, err
	}
	frozen, err := reviewWriteFrozen(db, b)
	if err != nil {
		return nil, err
	}
	if !frozen {
		return nil, fail(recoveryState, 409)
	}
	e := stopObservation(ex, res, now())
	h := sha512.Sum512(mustJSON(e))
	return reviewCollectionResponse(map[string]any{"task_id": e.Task, "execution_id": ex.ID, "last_seen": res.LastHeartbeat.UTC(), "observed_at": e.ObservedAt, "stop_digest": hex.EncodeToString(h[:])}), nil
}

func (a *App) incidentRecovery(tx *gorm.DB, p Principal, ex Execution, in reviewRecoveryInput) (any, error) {
	keys := a.incidentKeys(ex, p)
	if keys == nil {
		return nil, fail(recoveryUnavailable, 503)
	}
	freeze := in.Action == "freeze"
	if (!freeze && in.Action != "verify") || in.Revision < 1 || in.Stop != "" || in.Cleanup != "" || (freeze && (in.ObservedAt != "" || in.Signature != "")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return idem(tx, p, in.Key, "review."+recoveryNamespace()+"."+in.Action+":"+ex.ID, in, func() (any, error) {
		if a.Config.Mode != "test" {
			var actual HAContract
			if err := lock(tx).Take(&actual, "id = ?", "core").Error; err != nil {
				return nil, err
			}
			if !sit127Enabled(a.Config) || actual.SourceVersion != RuntimeSourceVersion || !sit127Window(now()) {
				return nil, fail(recoveryScope, 409)
			}
		}
		if ex.State != "OUTCOME_UNKNOWN" {
			return nil, fail(recoveryState, 409)
		}
		if err := revision(ex.Revision, in.Revision); err != nil {
			return nil, err
		}
		service := a.Config.SharedWorkload.ServiceID
		task := mapString(ex.Envelope, "task_id")
		scope := workspaceScope{service: service, module: "P4", app: reviewProfiles["primary"].ApplicationID, brand: ex.BrandID}
		// Match the order used by workspace replacement. Do not retire another
		// execution's binding even when the caller has administration rights.
		var row serviceTaskWorkspace
		if err := lock(tx).Select("task_key").Take(&row, "task_key = ?", scope.key("task", task)).Error; err != nil {
			return nil, err
		}
		var b serviceTaskBinding
		if err := lock(tx).Take(&b, "id = ?", bindingID(service, task)).Error; err != nil {
			return nil, err
		}
		if !b.matchesExecution(ex) || b.ExecutionID != ex.ID || b.Revoked || b.ExpiresAt == nil || b.Revision < 1 {
			return nil, fail(recoveryScope, 409)
		}
		frozen, err := reviewWriteFrozen(tx, b)
		if err != nil {
			return nil, err
		}
		if !freeze && !frozen {
			return nil, fail(recoveryState, 409)
		}
		// Expire the old write grant in this transaction. Any failed check rolls
		// this back. The original input, owner and history remain readable.
		if freeze && !frozen {
			at := now()
			if b.ExpiresAt.After(at) {
				q := tx.Model(&serviceTaskBinding{}).Where("id=? AND execution_id=? AND revision=? AND revoked=?", b.ID, ex.ID, b.Revision, false).Updates(map[string]any{"expires_at": at, "revision": b.Revision + 1})
				if q.Error != nil {
					return nil, q.Error
				}
				if q.RowsAffected != 1 {
					return nil, fail(recoveryState, 409)
				}
			}
		}
		var res Resource
		var cutoff time.Time
		blocker, err := a.recoveryFacts(tx, &ex, &res, &cutoff)
		if err != nil {
			return nil, err
		}
		if blocker != "" {
			return nil, fail(blocker, 409)
		}
		if res.State != "QUARANTINED" {
			return nil, fail(recoveryState, 409)
		}
		if freeze {
			if !frozen {
				marker := IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, ex.ID), Owner: ex.ID, RequestHash: digest([]any{b.ID, b.Revision, b.ExpiresAt, ex.ID, ex.Fence}), Response: "true", CreatedAt: now()}
				if err := tx.Create(&marker).Error; err != nil {
					return nil, err
				}
				if err := audit(tx, p, "automation.review_recovery.freeze", ex.BrandID, reviewProfiles["primary"].ApplicationID, "success", map[string]any{"execution_id": ex.ID, "revision": ex.Revision, "prior_expiry": b.ExpiresAt}); err != nil {
					return nil, err
				}
			}
			return map[string]any{"execution_id": ex.ID, "frozen": true, "released": false}, nil
		}

		var marker IdempotencyRecord
		if err := lock(tx).Take(&marker, "key_hash=? AND owner=?", reviewSourceKeyFor(reviewFreezeWriteScope, ex.ID), ex.ID).Error; err != nil {
			return nil, err
		}
		if marker.CreatedAt.IsZero() {
			return nil, fail(recoveryState, 409)
		}
		if marker.CreatedAt.After(cutoff) {
			cutoff = marker.CreatedAt
		}
		stamp, err := time.Parse(time.RFC3339Nano, in.ObservedAt)
		sig, decodeErr := hex.DecodeString(in.Signature)
		at := now()
		if err != nil || decodeErr != nil || stamp.Before(cutoff) || stamp.After(at) || at.Sub(stamp) > 2*time.Minute {
			return nil, fail("REVIEW_RECOVERY_EVIDENCE_INVALID", 422)
		}
		stop := SignedReviewEvidence{Evidence: stopObservation(ex, res, stamp.UTC()), Signature: sig}
		if !verifyObservedStop(keys.Stop, stop, res.LastHeartbeat.UTC()) {
			return nil, fail("REVIEW_RECOVERY_EVIDENCE_INVALID", 422)
		}
		// The independent cleanup observer attests only facts re-read under the
		// original execution, workspace, resource, binding and account locks.
		clean := stop.Evidence
		clean.Kind, clean.ObservedAt, clean.ProcessStopped, clean.ChannelClosed = "CLEANUP", at, false, false
		clean.WritesDrained, clean.NoResult, clean.StopDigest = true, true, reviewEvidenceRef(stop)
		cleanup := SignedReviewEvidence{Evidence: clean, Signature: keys.SignCleanup(mustJSON(clean))}
		records := []SignedReviewEvidence{stop, cleanup}
		witness := NewReviewRecoveryWitness(keys.Stop, keys.CleanupPublic(), records, false)
		if witness == nil {
			return nil, fail(recoveryUnavailable, 503)
		}
		witness.prehashedStop = true
		witness.lastSeen = res.LastHeartbeat.UTC()
		refs := map[string]any{"not_before": cutoff, "stop_evidence_ref": clean.StopDigest, "cleanup_evidence_ref": reviewEvidenceRef(cleanup), "resource_generation": res.Generation, "fencing_token": ex.Fence, "lease_id": ex.LeaseID}
		if !witness.Verify(&ex, refs) {
			return nil, fail("REVIEW_RECOVERY_EVIDENCE_INVALID", 422)
		}
		return finishReviewRecovery(tx, p, ex, res, digest([]any{reviewClosureKey(ex, res), refs}))
	})
}
