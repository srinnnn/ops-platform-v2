package core

import (
	"encoding/json"
	"strings"
	"time"

	"gorm.io/gorm"
)

const chromeRitualsScope = "chrome_rituals_price"

// Only the original browser registration identifies the installed extension version.
func supportsRitualsSearch(tx *gorm.DB, resourceID string) (bool, error) {
	var browser Resource
	if err := authorizationLookup(tx.Select("runtime_version").Take(&browser, "id = ?", resourceID).Error, "REVIEW_DEVICE_OFFLINE", 409); err != nil {
		return false, err
	}
	return versionAtLeast(browser.RuntimeVersion, "0.2.7"), nil
}

func ritualsScope(brand, app string) bool {
	return brand == ritualsPriceAuditBrand && app == ritualsPriceAuditApp
}

func (in reviewStart) chromeScope() string {
	if !in.validChromeScope() {
		return ""
	}
	return chromeCapability(in.BrandID, in.ApplicationID)
}

// A poll for one collector cannot renew another collector's readiness.
func ritualsPresenceKey(id string) string {
	return digest([]string{"core.review-start.presence.v1", id, chromeRitualsScope})
}

type ritualsChromeDocument struct {
	Task struct {
		registeredPilotTask
		Brand        string `json:"brand"`
		Version      string `json:"summary_version"`
		Confirmation string `json:"pdf_confirmation_sha256"`
		IssuedAt     string `json:"dispatch_issued_at"`
		ExecutionID  string `json:"execution_id"`
		Submission   struct {
			Attempted bool       `json:"attempted"`
			Key       string     `json:"key"`
			Due       *time.Time `json:"due_at"`
		} `json:"_execution_submission"`
		ScheduledFor *time.Time `json:"scheduled_for"`
		Index        *struct {
			Browser chromeBinding `json:"browser"`
			Binding string        `json:"binding"`
			SHA256  string        `json:"sha256"`
			Stop    string        `json:"stop_sha256"`
		} `json:"_rituals_index"`
		Capture string                  `json:"capture_sha256"`
		Fact    *reviewCollectionResult `json:"review_result"`
		Receipt *struct {
			ResultID string `json:"result_id"`
			Hash     string `json:"result_sha256"`
		} `json:"result_receipt"`
	} `json:"task"`
	Archive reviewCollectionArchive `json:"archive"`
}

func validateRitualsDispatch(payload workspaceJSON, ex Execution, in *reviewStart) error {
	var doc ritualsChromeDocument
	denied := fail("PERMISSION_DENIED", 403)
	if json.Unmarshal([]byte(payload), &doc) != nil {
		return denied
	}
	t := doc.Task
	issued, err := time.Parse(time.RFC3339Nano, t.IssuedAt)
	shop, tool := registeredPilotShop(ex.BrandID, ritualsPriceAuditApp)
	if !ritualsScope(t.BrandID, t.ApplicationID) || t.Brand != "Rituals" || t.Tool != tool || t.ShopID != shop || t.Operation != "price" || t.Version != reviewCollectionVersion ||
		t.EmployeeID != ex.EmployeeID || !ritualsTaskID.MatchString(t.TaskID) || t.TaskID != mapString(ex.Envelope, "task_id") ||
		!validSHA256(t.Confirmation) || !validSHA256(t.StandardSHA256) || !t.Submission.Attempted || t.Submission.Key != t.TaskID || t.Submission.Due != nil || t.ScheduledFor != nil ||
		err != nil || issued.After(now()) || t.IssuedAt != mapString(ex.Envelope, "issued_at") || t.ExecutionID != "" && t.ExecutionID != ex.ID ||
		ex.State == "SCHEDULED" || mapString(ex.Envelope, "task_type") != "review" || in != nil && (!in.validChromeScope() || !in.ChromeRitualsPrice) {
		return denied
	}
	// Functions can recover an already dispatched execution ID on its first leased read.
	idx := t.Index
	if idx == nil && t.Capture == "" && t.Receipt == nil && len(doc.Archive.Output.Files) == 0 {
		return nil
	}
	mismatch := fail("CAPTURE_BINDING_MISMATCH", 409)
	if idx == nil || t.ExecutionID != ex.ID || !strings.HasPrefix(ex.ResourceID, reviewStartPrefix) || ex.Fence < 1 || ex.LeaseID == "" ||
		!validSHA256(idx.SHA256) || idx.Stop != "" && (!validSHA256(idx.Stop) || t.Receipt == nil) ||
		idx.Binding != digest(map[string]any{"execution_id": ex.ID, "resource_id": ex.ResourceID, "resource_generation": 1, "lease_id": ex.LeaseID, "fencing_token": ex.Fence}) {
		return mismatch
	}
	if in != nil && idx.Browser != (chromeBinding{in.TaskID, ex.EmployeeID, ex.ID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, ex.ResourceID, 1, ex.LeaseID, ex.Fence}) {
		return mismatch
	}
	return nil
}

// The same browser may refresh its field plan before capture only.
func guardRitualsTransition(previous, next workspaceJSON) error {
	var b, n ritualsChromeDocument
	mismatch := fail("CAPTURE_BINDING_MISMATCH", 409)
	if json.Unmarshal([]byte(previous), &b) != nil || json.Unmarshal([]byte(next), &n) != nil ||
		b.Task.Confirmation != n.Task.Confirmation || b.Task.ExecutionID != "" && b.Task.ExecutionID != n.Task.ExecutionID {
		return mismatch
	}
	before, after := b.Task.Index, n.Task.Index
	if before != nil && (after == nil || before.Browser != after.Browser || before.Binding != after.Binding ||
		before.Stop != "" && before.Stop != after.Stop || b.Task.Capture != "" && (before.SHA256 != after.SHA256 || b.Task.Capture != n.Task.Capture)) {
		return mismatch
	}
	return nil
}

func (a *App) verifyRitualsStop(tx *gorm.DB, ex Execution, proof reviewClosureProof) error {
	task := mapString(ex.Envelope, "task_id")
	g := reviewSessionGrant{TaskID: task, ExecutionID: ex.ID, EmployeeID: ex.EmployeeID, BrandID: ex.BrandID, ApplicationID: ritualsPriceAuditApp, ResourceID: ex.ResourceID}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return err
	}
	if !in.isChrome() {
		return nil
	}
	if _, err := a.reviewStartDevice(tx, g); err != nil {
		return err
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: ex.BrandID, app: g.ApplicationID}
	row, err := findWorkspace(lock(tx), scope, task)
	if err != nil {
		return err
	}
	var doc ritualsChromeDocument
	var summary reviewCollectionPublic
	mismatch := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	if row.EmployeeID != ex.EmployeeID || !registeredPilotOriginal(tx, scope, row) || validateRitualsDispatch(row.Payload, ex, &in) != nil ||
		json.Unmarshal([]byte(row.Payload), &doc) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
		return mismatch
	}
	t := doc.Task
	if t.Index == nil || t.Index.Stop != proof.ProofSHA256 || summary.ExecutionID != ex.ID || proof.ResultID != task ||
		t.Receipt == nil || t.Receipt.ResultID != task || t.Receipt.Hash != proof.ResultSHA256 ||
		!validSHA256(t.Capture) || t.Capture != summary.CaptureSHA256 || !t.Fact.ritualsConclusion() || summary.ReviewResult == nil || *t.Fact != *summary.ReviewResult ||
		t.Fact.Producer != "FUNCTIONS" || t.Fact.StandardSHA256 != t.StandardSHA256 || t.Fact.CaptureSHA256 != t.Capture || t.Fact.ResultSHA256 != proof.ResultSHA256 ||
		summary.FileArchive == nil || summary.FileArchive.State != "VERIFIED" {
		return mismatch
	}
	for _, out := range []reviewCollectionArchivePhase{doc.Archive.Output, summary.FileArchive.Output} {
		if out.State != "VERIFIED" || len(out.Files) != 1 || out.Files[0] != (reviewCollectionArchiveFile{FileID: proof.OutputFileID, SHA256: proof.OutputSHA256}) {
			return mismatch
		}
	}
	return nil
}
