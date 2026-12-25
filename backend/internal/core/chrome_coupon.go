package core

import (
	"encoding/json"
	"reflect"
	"strings"
	"time"

	"gorm.io/gorm"
)

const chromeCouponScope = "chrome_coupon"

func couponScope(brand, app string) bool {
	if brand == "" || app == "" {
		return false
	}
	return brand == reviewProfiles["coupon"].BrandID && app == reviewProfiles["coupon"].ApplicationID
}

type chromeCouponDocument struct {
	Task struct {
		registeredPilotTask
		Brand      string `json:"brand"`
		Version    string `json:"summary_version"`
		IssuedAt   string `json:"dispatch_issued_at"`
		Execution  string `json:"execution_id"`
		Submission struct {
			Attempted bool       `json:"attempted"`
			Key       string     `json:"key"`
			Due       *time.Time `json:"due_at"`
		} `json:"_execution_submission"`
		Parameters struct {
			IDs []string `json:"coupon_ids"`
		} `json:"parameters"`
		Identity struct {
			Subject string `json:"merchant_subject"`
			Shop    struct {
				Scope string `json:"internal_scope"`
				Code  string `json:"code"`
				ID    string `json:"native_id"`
				Name  string `json:"name"`
			} `json:"expected_shop"`
		} `json:"collector_identity_config"`
		Binding  *chromeBinding          `json:"_chrome_coupon_binding"`
		Stop     string                  `json:"_chrome_coupon_stop"`
		Started  bool                    `json:"review_started"`
		Capture  string                  `json:"capture_sha256"`
		Fact     *reviewCollectionResult `json:"review_result"`
		Revision int                     `json:"coupon_review_revision"`
		Checks   map[string]string       `json:"coupon_checks"`
		Pending  json.RawMessage         `json:"coupon_review_pending"`
		Archives []struct {
			reviewCollectionArchivePhase
			Revision int `json:"revision"`
		} `json:"coupon_review_archives"`
	} `json:"task"`
	Archive reviewCollectionArchive `json:"archive"`
}

// Only a fresh immediate coupon submission is eligible. The original employee,
// shop, one-use resource and lease must still match after collection.
func (a *App) validateCouponDispatch(payload workspaceJSON, ex Execution, in *reviewStart) error {
	var doc chromeCouponDocument
	denied := fail("PERMISSION_DENIED", 403)
	if json.Unmarshal([]byte(payload), &doc) != nil {
		return denied
	}
	t := doc.Task
	issued, err := time.Parse(time.RFC3339Nano, t.IssuedAt)
	entry := a.registeredPilot(ex.BrandID, reviewProfiles["coupon"].ApplicationID)
	if t.ExportConfirmed || !documentTaskID.MatchString(t.TaskID) || t.Brand != reviewProfiles["coupon"].Code || t.BrandID != ex.BrandID ||
		t.ApplicationID != reviewProfiles["coupon"].ApplicationID || t.Operation != "coupon" || !entry.matches(t.ShopID, t.Tool, t.Operation) || ex.AccountRef != digest([]string{ex.BrandID, entry.ShopID}) ||
		t.Identity.Shop.Scope != entry.ShopID || t.Identity.Subject == "" || t.Identity.Shop.Code == "" || t.Identity.Shop.ID == "" || t.Identity.Shop.Name == "" ||
		len(t.Parameters.IDs) == 0 || t.Version != reviewCollectionVersion || t.EmployeeID != ex.EmployeeID ||
		t.TaskID != mapString(ex.Envelope, "task_id") || !t.Submission.Attempted || t.Submission.Key != t.TaskID ||
		t.Submission.Due != nil || err != nil || issued.After(now()) || t.IssuedAt != mapString(ex.Envelope, "issued_at") ||
		t.Execution != "" && t.Execution != ex.ID {
		return denied
	}
	if t.Binding == nil && !t.Started && t.Capture == "" && t.Fact == nil && t.Stop == "" &&
		t.Revision == 0 && t.Pending == nil && len(t.Archives) == 0 && len(doc.Archive.Output.Files) == 0 {
		return nil
	}
	if t.Binding == nil || !t.Started || !validSHA256(t.Capture) || t.Execution != ex.ID ||
		!strings.HasPrefix(ex.ResourceID, reviewStartPrefix) || ex.Fence < 1 || ex.LeaseID == "" ||
		in != nil && *t.Binding != (chromeBinding{in.TaskID, ex.EmployeeID, ex.ID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, ex.ResourceID, 1, ex.LeaseID, ex.Fence}) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	return nil
}

func guardCouponTransition(previous, next workspaceJSON) error {
	var before, after chromeCouponDocument
	if json.Unmarshal([]byte(previous), &before) != nil || json.Unmarshal([]byte(next), &after) != nil ||
		!reflect.DeepEqual(before.Task.Parameters, after.Task.Parameters) || before.Task.Identity != after.Task.Identity ||
		before.Task.Binding != nil && (after.Task.Binding == nil || *before.Task.Binding != *after.Task.Binding ||
			before.Task.Capture != after.Task.Capture || before.Task.Revision > after.Task.Revision) ||
		before.Task.Stop != "" && !reflect.DeepEqual(before, after) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	return nil
}

// The initial capture archive and earlier human revisions cannot close this
// assignment. The reverse file receipt is independently checked by Core.
func (a *App) verifyCouponStopWorkspace(tx *gorm.DB, ex Execution, proof reviewClosureProof, in reviewStart, scope workspaceScope, row serviceTaskWorkspace) error {
	var doc chromeCouponDocument
	var summary reviewCollectionPublic
	mismatch := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	if row.EmployeeID != ex.EmployeeID || a.validateChromeDispatch(row.Payload, ex, &in) != nil ||
		json.Unmarshal([]byte(row.Payload), &doc) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil ||
		!registeredPilotOriginal(tx, scope, row) {
		return mismatch
	}
	t := doc.Task
	if t.Binding == nil || t.Stop != proof.ProofSHA256 || proof.ResultID != t.TaskID || summary.ExecutionID != ex.ID ||
		!summary.ChromeCoupon || summary.State != "COMPLETED" || t.Revision < 1 || t.Pending != nil || len(t.Archives) != t.Revision || len(t.Checks) != len(t.Parameters.IDs) ||
		t.Fact == nil || summary.ReviewResult == nil || *summary.ReviewResult != *t.Fact ||
		t.Fact.Producer != "FUNCTIONS" || !t.Fact.Complete || !contains([]string{"PASS", "FAIL"}, t.Fact.Outcome) || t.Fact.ResultSHA256 != proof.ResultSHA256 ||
		t.Fact.StandardSHA256 != t.StandardSHA256 || t.Fact.CaptureSHA256 != t.Capture || summary.CaptureSHA256 != t.Capture ||
		summary.FileArchive == nil || summary.FileArchive.State != "VERIFIED" ||
		doc.Archive.Output.State != "VERIFIED" || len(doc.Archive.Output.Files) != 1 {
		return mismatch
	}
	for _, id := range t.Parameters.IDs {
		if !contains([]string{"passed", "problem"}, t.Checks[id]) {
			return mismatch
		}
	}
	latest := t.Archives[t.Revision-1]
	if latest.Revision != t.Revision || latest.State != "VERIFIED" || len(latest.Files) != 1 ||
		latest.Files[0] != (reviewCollectionArchiveFile{FileID: proof.OutputFileID, SHA256: proof.OutputSHA256}) ||
		!reflect.DeepEqual(summary.FileArchive.Output, latest.reviewCollectionArchivePhase) {
		return mismatch
	}
	return nil
}
