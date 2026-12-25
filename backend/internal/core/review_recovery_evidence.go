package core

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"time"
)

// Recovery attestations are immutable inputs from two separately trusted
// observers. No request can provide the keys, mint a receipt or set a verdict.
type ReviewRecoveryEvidence struct {
	Version, Kind, Cluster, Brand, Application, Account, Employee, Task, Execution, Resource, Lease string
	Generation, Fence                                                                               int64
	ObservedAt                                                                                      time.Time
	ProcessStopped, ChannelClosed, WritesDrained, NoResult                                          bool
	StopDigest                                                                                      string
}
type SignedReviewEvidence struct {
	Evidence  ReviewRecoveryEvidence
	Signature []byte
}
type ReviewRecoveryWitness struct {
	prehashedStop bool
	lastSeen      time.Time
	stop, cleanup ed25519.PublicKey
	records       map[string]SignedReviewEvidence
	synthetic     bool
}

// Install only through the recovery-specific dependency, never generic closure.
func NewReviewRecoveryWitness(stop, cleanup ed25519.PublicKey, records []SignedReviewEvidence, synthetic bool) *ReviewRecoveryWitness {
	if len(stop) != ed25519.PublicKeySize || len(cleanup) != ed25519.PublicKeySize || bytes.Equal(stop, cleanup) || len(records) == 0 {
		return nil
	}
	w := &ReviewRecoveryWitness{stop: bytes.Clone(stop), cleanup: bytes.Clone(cleanup), records: map[string]SignedReviewEvidence{}, synthetic: synthetic}
	for _, record := range records {
		record.Signature = bytes.Clone(record.Signature)
		w.records[reviewEvidenceRef(record)] = record
	}
	return w
}
func reviewEvidenceRef(r SignedReviewEvidence) string {
	raw, _ := json.Marshal(r)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
func (w *ReviewRecoveryWitness) Synthetic() bool { return w == nil || w.synthetic }
func (w *ReviewRecoveryWitness) Verify(ex *Execution, refs map[string]any) bool {
	if w == nil || ex == nil || ex.LeaseExpiresAt == nil || ex.LeaseID == "" || ex.Fence <= 0 || ex.CreatedAt.IsZero() {
		return false
	}
	generation, ok := refs["resource_generation"].(int64)
	if !ok || generation < 1 || refs["lease_id"] != ex.LeaseID || refs["fencing_token"] != ex.Fence {
		return false
	}
	sid, cid := mapString(refs, "stop_evidence_ref"), mapString(refs, "cleanup_evidence_ref")
	s, ok := w.records[sid]
	if !ok {
		return false
	}
	c, ok := w.records[cid]
	if !ok || sid == cid {
		return false
	}
	expected := ReviewRecoveryEvidence{Version: "P4_FAULT_V1", Cluster: sitWorkspaceCluster, Brand: ex.BrandID, Application: reviewProfiles["primary"].ApplicationID, Account: ex.AccountRef, Employee: ex.EmployeeID, Task: mapString(ex.Envelope, "task_id"), Execution: ex.ID, Resource: ex.ResourceID, Lease: ex.LeaseID, Generation: generation, Fence: ex.Fence}
	if !primaryActivityScope(ex.BrandID, mapString(ex.Envelope, "application_id")) || expected.Task == "" || ex.AccountRef != digest([]string{ex.BrandID, releasedReviewShop(ex.BrandID)}) {
		return false
	}
	stop, clean := expected, expected
	stop.Kind, stop.ObservedAt, stop.ProcessStopped, stop.ChannelClosed = "STOP", s.Evidence.ObservedAt, true, true
	clean.Kind, clean.ObservedAt, clean.WritesDrained, clean.NoResult, clean.StopDigest = "CLEANUP", c.Evidence.ObservedAt, true, true, sid
	cutoff, ok := refs["not_before"].(time.Time)
	if !ok || cutoff.IsZero() || stop.ObservedAt.Before(cutoff) {
		return false
	}
	at := now()
	if s.Evidence != stop || c.Evidence != clean || stop.ObservedAt.Before(ex.CreatedAt) || clean.ObservedAt.Before(stop.ObservedAt) || clean.ObservedAt.Before(*ex.LeaseExpiresAt) || clean.ObservedAt.After(at) || at.Sub(clean.ObservedAt) > 5*time.Minute {
		return false
	}
	for _, p := range []struct {
		key ed25519.PublicKey
		r   SignedReviewEvidence
	}{{w.stop, s}, {w.cleanup, c}} {
		b, err := json.Marshal(p.r.Evidence)
		if w.prehashedStop && p.r.Evidence.Kind == "STOP" {
			if err != nil || !verifyObservedStop(p.key, p.r, w.lastSeen) {
				return false
			}
			continue
		}
		if err != nil || !ed25519.Verify(p.key, b, p.r.Signature) {
			return false
		}
	}
	return true
}
