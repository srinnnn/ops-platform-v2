package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
)

// One Shanghai assignment and its original merchant ZIP. The old browser
// registration proves possession only. No session, resource or lease is renewed.
const (
	bapeArchivePurpose  = "ops-core/bape-archive/v1"
	bapeSnapshotPurpose = "ops-core/bape-export-snapshot/v1"
	bapeArchivePair     = "02fb2602cb3f410e231b0f798c3b0d323c0a6857f812796b6b4dc70e817f34e9"
	bapeArchiveCapture  = "58c814ba3f894ce4df56545bc636d116515c7abc9bde78d36eda1fe21214507a"
)

func (a *App) bapeArchiveIncident(task, execution string) bool {
	return a.syntheticBapeArchive() || a.Config.Mode == "production" && a.shanghaiPortalConfigured() && textHash(task+"/"+execution) == bapeArchivePair
}

func (a *App) syntheticBapeArchive() bool {
	return a.Config.Mode == "test" && a.Config.DatabaseDriver == "sqlite" && a.Config.HA == nil
}

type bapeArchiveGrant struct {
	Ref, Login, Challenge, Credential, Evidence string
	Assignment, Original, Event                 string
	Revision                                    int64
	RedeemBy, ExpiresAt                         time.Time
	PreviousSHA256                              string `json:",omitempty"`
}

func archiveKey(id string) string  { return reviewSourceKeyFor(bapeArchivePurpose, id) }
func snapshotKey(id string) string { return reviewSourceKeyFor(bapeSnapshotPurpose, id) }

func (g bapeArchiveGrant) key(id string) string {
	if g.PreviousSHA256 != "" {
		return snapshotKey(id)
	}
	return archiveKey(id)
}

func readBapeArchive(tx *gorm.DB, id string) (*bapeArchiveGrant, error) {
	first, err := readBapeArchiveGrant(tx, id, archiveKey(id))
	if err != nil {
		return nil, err
	}
	snapshot, err := readBapeArchiveGrant(tx, id, snapshotKey(id))
	if err != nil {
		return nil, err
	}
	if snapshot == nil {
		return first, nil
	}
	// Never fall back to the first approval, even if the second one is
	// damaged, expired or has not been exchanged yet.
	if first == nil || snapshot.PreviousSHA256 != digest(first) || !validSHA256(first.Credential) ||
		first.ExpiresAt.After(now()) || first.Ref == snapshot.Ref || first.Challenge == snapshot.Challenge ||
		first.Login == snapshot.Login || first.Event != snapshot.Event || first.Original != snapshot.Original ||
		first.Revision != snapshot.Revision || first.Credential == snapshot.Credential {
		return nil, fail("RECOVERY_STATE_CONFLICT", 409)
	}
	return snapshot, nil
}

func readBapeArchiveGrant(tx *gorm.DB, id, key string) (*bapeArchiveGrant, error) {
	var row IdempotencyRecord
	err := tx.Take(&row, "key_hash = ?", key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var g bapeArchiveGrant
	var index IdempotencyRecord
	if row.Owner != id || json.Unmarshal([]byte(row.Response), &g) != nil || row.RequestHash != digest(g) || key != g.key(id) ||
		!ritualsTaskID.MatchString(g.Ref) || !validReviewSessionProof(g.Challenge) || !validSHA256(g.Login) ||
		!validSHA256(g.Evidence) || !validSHA256(g.Event) || !validSHA256(g.Assignment) || !validSHA256(g.Original) ||
		g.Credential != "" && !validSHA256(g.Credential) || g.Revision < 1 || g.RedeemBy.IsZero() || g.RedeemBy.After(g.ExpiresAt) ||
		tx.Take(&index, "key_hash = ?", retiredReviewKey(g.Challenge)).Error != nil || index.Owner != id ||
		index.Response != g.Ref || index.RequestHash != digest([]string{bapeArchivePurpose, id, g.Challenge}) ||
		row.CreatedAt.IsZero() || !row.CreatedAt.Equal(index.CreatedAt) {
		return nil, fail("RECOVERY_STATE_CONFLICT", 409)
	}
	return &g, nil
}

func bapePreArchiveWorkspace(row serviceTaskWorkspace, ex Execution) bool {
	var doc bapeChromeDocument
	var summary reviewCollectionPublic
	var public map[string]json.RawMessage
	fields := bapeWithoutOutput(row.Payload)
	if !bapeUncollected(row.Payload) || json.Unmarshal([]byte(row.Payload), &doc) != nil ||
		json.Unmarshal([]byte(row.Summary), &summary) != nil || json.Unmarshal([]byte(row.Summary), &public) != nil ||
		string(fields["progress_revision"]) != "1" || string(public["progress_revision"]) != "1" ||
		string(fields["progress_status"]) != "\"RUNNING\"" || fields["_chrome_bape_archive_ref"] != nil ||
		fields["_chrome_bape_stop"] != nil || fields["no_export_proof"] != nil || fields["failure_reason"] != nil ||
		fields["_chrome_bape_rejection"] != nil || doc.Task.notSent() || doc.Task.ExecutionID != ex.ID ||
		summary.ExecutionID != ex.ID || !summary.ExportConfirmed || summary.State != "RUNNING" {
		return false
	}
	t := doc.Task
	start, err1 := time.Parse(time.RFC3339Nano, t.SubmittedAfter)
	registered, err2 := time.Parse(time.RFC3339Nano, t.RegisteredAt)
	issued, err3 := time.Parse(time.RFC3339Nano, t.IssuedAt)
	if t.State != "RUNNING" || t.Binding == nil || !validSHA256(t.Inventory) || t.baselineDigest("") == "" ||
		err1 != nil || err2 != nil || err3 != nil || registered.Before(issued) || registered.After(*ex.LeaseExpiresAt) ||
		start.Before(issued.Add(-5*time.Second)) || start.After(registered.Add(30*time.Second)) {
		return false
	}
	c, r, f := summary.Collection, summary.ReviewResult, summary.FileArchive
	return summary.CaptureSHA256 == "" && summary.ExecutionFinishedAt == nil && summary.DeliveryFinishedAt == nil &&
		c != nil && c.State == "NOT_COLLECTED" && c.Complete == nil && c.RecordCount == nil && c.FileCount == nil &&
		r != nil && !r.Complete && r.Outcome == "UNKNOWN" && r.ResultSHA256 == "" && r.CaptureSHA256 == "" &&
		f != nil && f.State == "PENDING" && f.Output.State == "NOT_STAGED" && len(f.Output.Files) == 0
}

func bapeArchiveChallenge(login LoginSession, phase, evidence string) string {
	return digest([]any{bapeArchivePurpose, login.SessionHash, login.EmployeeID, phase, evidence, now().Unix() / 120})
}

func (a *App) bapeArchiveCandidate(tx *gorm.DB, login LoginSession, ex Execution, res Resource, account AccountLock, binding serviceTaskBinding, previous *bapeArchiveGrant) (bapeOriginalBrowser, *bapeExpiryEvidence) {
	var original bapeOriginalBrowser
	if !a.bapeArchiveIncident(binding.TaskID, ex.ID) || !bapeScope(ex.BrandID, binding.ApplicationID) ||
		ex.EmployeeID != login.EmployeeID || ex.ResourceID != res.ID || res.OwnerSubject != ex.EmployeeID || res.EmployeeID != ex.EmployeeID ||
		!reviewDispatchEnvelope(ex.Envelope) || mapString(ex.Envelope, "task_type") != "review" || res.Kind != "EMPLOYEE_AGENT" ||
		!contains(res.Capabilities, "p4-session") || ex.ClosureState != "" || ex.RecoveryRef != "" || ex.ResultRef != "" ||
		ex.State != "OUTCOME_UNKNOWN" || ex.ErrorCode != "LEASE_EXPIRED" || ex.LeaseExpiresAt == nil || ex.LeaseExpiresAt.After(now()) ||
		res.State != "QUARANTINED" || account.ExecutionID != ex.ID || account.Fence != ex.Fence ||
		binding.ExpiresAt == nil || !binding.ExpiresAt.After(now()) || binding.Revoked || !binding.matchesExecution(ex) ||
		lockCurrentApproval(tx, login) != nil {
		return original, nil
	}
	e := a.bapeStoppedBeforeUpload(tx, ex, res, binding, &original, true)
	if e == nil || original.device.LoginHash == login.SessionHash || !validSHA256(login.SessionHash) {
		return original, nil
	}
	if previous != nil && (login.SessionHash == previous.Login ||
		!stoppedBapeArchive(tx, now(), ex, res, binding, original, *e, *previous)) {
		return original, nil
	}
	return original, e
}

// The first consent advanced the task binding once, after its evidence was
// captured. Reconstruct that exact pre-consent revision without changing it.
func stoppedBapeArchive(tx *gorm.DB, at time.Time, ex Execution, res Resource, b serviceTaskBinding, o bapeOriginalBrowser, e bapeExpiryEvidence, g bapeArchiveGrant) bool {
	if g.PreviousSHA256 != "" || !validSHA256(g.Credential) || !g.ExpiresAt.Before(at) || ex.EventRevision != 3 ||
		g.Login == o.device.LoginHash || g.Challenge == o.grant.Challenge || g.Revision != ex.Revision ||
		b.Revision < 2 || b.Revoked || b.ExpiresAt == nil || !b.ExpiresAt.After(at) || g.Original != e.Workspace ||
		g.Event != e.Event || g.Assignment != bapeArchiveAssignment(ex, res, b, o) {
		return false
	}
	e.BindingRevision--
	var login LoginSession
	var row IdempotencyRecord
	return g.Evidence == digest(e) &&
		lock(tx).Take(&login, "session_hash = ? AND employee_id = ?", g.Login, ex.EmployeeID).Error == nil && login.Active && !login.Revoked &&
		tx.Take(&row, "key_hash = ?", archiveKey(ex.ID)).Error == nil && row.RequestHash == digest(g) &&
		row.CreatedAt.Before(g.RedeemBy) && g.RedeemBy.Equal(earliestReviewSessionTime(row.CreatedAt.Add(reviewSessionApprovalTTL), g.ExpiresAt)) &&
		g.ExpiresAt.Equal(earliestReviewSessionTime(row.CreatedAt.Add(reviewSessionExecutionTTL), login.ExpiresAt, *b.ExpiresAt))
}

func (a *App) approveBapeArchive(tx *gorm.DB, p Principal, login LoginSession, in reviewRecoveryAction, ex Execution, res Resource, account AccountLock, binding serviceTaskBinding) (any, error) {
	conflict := fail("RECOVERY_STATE_CONFLICT", 409)
	c := in.DeviceConfirmation
	if c == nil || !validReviewSessionProof(c.CodeChallenge) || !validSHA256(c.Proof) ||
		login.EmployeeID != ex.EmployeeID || !a.bapeArchiveIncident(binding.TaskID, ex.ID) || in.Revision != ex.Revision {
		return nil, conflict
	}
	existing, err := readBapeArchive(tx, ex.ID)
	if err != nil || existing == nil && !a.syntheticBapeArchive() || existing != nil && existing.PreviousSHA256 != "" {
		return nil, conflict
	}
	phase := "ARCHIVE_REQUIRED"
	snapshot := existing != nil && !existing.ExpiresAt.After(now())
	// The first confirmation has an immutable idempotency receipt. Never
	// replay it for the second consent, even with the original request.
	if snapshot != (in.Key == "bape-snapshot-"+ex.ID) || existing != nil && !snapshot && existing.Login != login.SessionHash {
		return nil, conflict
	}
	if snapshot {
		phase = "SNAPSHOT_REQUIRED"
	}
	return idem(tx, p, in.Key, "review.recovery:"+ex.ID, in, func() (any, error) {
		if existing != nil && !snapshot {
			return nil, conflict
		}
		o, e := a.bapeArchiveCandidate(tx, login, ex, res, account, binding, existing)
		if e == nil || c.Challenge != bapeArchiveChallenge(login, phase, digest(e)) || c.CodeChallenge == o.grant.Challenge {
			return nil, conflict
		}
		mac := hmac.New(sha256.New, []byte(*o.device.CredentialHash))
		mac.Write([]byte(bapeArchivePurpose + "\n" + c.Challenge + "\n" + o.grant.Challenge + "\n" + c.CodeChallenge))
		if !hmac.Equal([]byte(c.Proof), []byte(hex.EncodeToString(mac.Sum(nil)))) {
			return nil, conflict
		}
		var used int64
		if tx.Model(&reviewSessionGrant{}).Where("challenge = ?", c.CodeChallenge).Count(&used).Error != nil || used != 0 ||
			checkReviewChallenge(tx, c.CodeChallenge) != nil {
			return nil, conflict
		}

		// Invalidate previously issued P4 task claims without extending their
		// binding. The original Chrome grant stays untouched and expired.
		binding.Revision++
		if err := tx.Save(&binding).Error; err != nil {
			return nil, err
		}
		at := now()
		g := bapeArchiveGrant{Ref: newID(), Login: login.SessionHash, Challenge: c.CodeChallenge, Evidence: digest(e),
			Assignment: bapeArchiveAssignment(ex, res, binding, o), Original: e.Workspace, Event: e.Event, Revision: ex.Revision,
			ExpiresAt: earliestReviewSessionTime(at.Add(reviewSessionExecutionTTL), login.ExpiresAt, *binding.ExpiresAt)}
		g.RedeemBy = earliestReviewSessionTime(at.Add(reviewSessionApprovalTTL), g.ExpiresAt)
		action := "automation.review_recovery.archive"
		if snapshot {
			g.PreviousSHA256 = digest(existing)
			action = "automation.review_recovery.snapshot"
		}
		if !g.RedeemBy.After(at) {
			return nil, conflict
		}
		// Reserve this verifier against all ordinary device approvals too.
		index := retiredReviewKey(g.Challenge)
		if err := tx.Create(&[]IdempotencyRecord{
			{KeyHash: g.key(ex.ID), Owner: ex.ID, RequestHash: digest(g), Response: string(mustJSON(g)), CreatedAt: at},
			{KeyHash: index, Owner: ex.ID, RequestHash: digest([]string{bapeArchivePurpose, ex.ID, g.Challenge}), Response: g.Ref, CreatedAt: at},
		}).Error; err != nil {
			return nil, err
		}
		if err := audit(tx, p, action, ex.BrandID, binding.ApplicationID, "success", map[string]any{
			"execution_id": ex.ID, "task_id": in.Task, "shop_id": "22", "device_suffix": reviewSuffix(o.device.ID), "proof_sha256": g.Evidence}); err != nil {
			return nil, err
		}
		return map[string]any{"execution_id": ex.ID, "revision": ex.Revision, "state": ex.State, "phase": "ARCHIVING"}, nil
	})
}

func bapeArchiveAssignment(ex Execution, res Resource, b serviceTaskBinding, o bapeOriginalBrowser) string {
	return digest([]any{ex.ID, ex.AccountRef, ex.Envelope, ex.ExpiresAt.UTC(), ex.ResourceID, ex.LeaseID, ex.Fence, ex.LeaseExpiresAt.UTC(),
		res.Generation, res.LastHeartbeat.UTC(), b.ID, b.Revision, b.ExpiresAt.UTC(), o.identity(), o.grant.ExpiresAt.UTC(),
		o.grant.RedeemBy.UTC(), o.grant.CredentialHash, o.device.CredentialHash})
}

func (a *App) bapeArchiveStatus(tx *gorm.DB, login LoginSession, ex Execution, res Resource, account AccountLock, binding serviceTaskBinding) map[string]string {
	g, err := readBapeArchive(tx, ex.ID)
	// The pinned incident already consumed the original approval. Missing
	// history must not create a fresh first consent.
	if err != nil || g == nil && !a.syntheticBapeArchive() {
		return nil
	}
	phase, evidence := "ARCHIVE_REQUIRED", ""
	switch {
	case g == nil || ex.ClosureState == "" && g.PreviousSHA256 == "" && !g.ExpiresAt.After(now()):
		_, e := a.bapeArchiveCandidate(tx, login, ex, res, account, binding, g)
		if e == nil {
			return nil
		}
		if g != nil {
			phase = "SNAPSHOT_REQUIRED"
		}
		evidence = digest(e)
	case ex.ClosureState == "RECEIVED":
		// A later claim advances the store fence without changing this receipt.
		released := account.Fence == ex.Fence && account.ExecutionID == "" ||
			account.Fence > ex.Fence && account.ExecutionID != ex.ID
		if ex.State != "EXECUTION_COMPLETED" || ex.ErrorCode != "" || ex.RecoveryRef != "" || ex.ResultRef != binding.TaskID ||
			ex.Revision != g.Revision+1 || !validSHA256(g.Event) || bapeStoppedEvents(tx, ex, true, true) != g.Event || res.State != "OFFLINE" || !released ||
			checkBapeTerminalEvent(tx, ex) != nil || !validSHA256(g.Credential) {
			return nil
		}
		receipt, err := a.scopedReviewReceipt(tx, Principal{Kind: "employee", EmployeeID: login.EmployeeID}, ex.BrandID, binding.ApplicationID, binding.TaskID)
		v, ok := receipt.(map[string]any)
		if err != nil || !ok || v["closure_state"] != "RECEIVED" || v["result_ref"] != binding.TaskID || v["execution_id"] != ex.ID {
			return nil
		}
		phase, evidence = "ARCHIVED", g.Evidence
	default:
		if g.Login != login.SessionHash {
			return nil
		}
		if _, err := a.activeBapeArchive(tx, ex, res, account, binding, g); err != nil {
			return nil
		}
		phase, evidence = "ARCHIVING", g.Evidence
	}
	return map[string]string{"phase": phase, "challenge": bapeArchiveChallenge(login, phase, evidence)}
}
