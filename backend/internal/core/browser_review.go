package core

import (
	"encoding/json"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const browserReviewType = "review_browser"
const browserReviewKind = "BROWSER_EXTENSION"

type browserJob struct {
	Execution   string `json:"execution_id"`
	Preparation string `json:"preparation_id"`
	Preview     string `json:"preview_sha256"`
	Activity    string `json:"activity_id"`
	Brand       string `json:"brand"`
	Status      string `json:"status"`
	Stage       string `json:"stage"`
	Read        int    `json:"read"`
	Total       int    `json:"total"`
	Expires     int64  `json:"expires_at"`
}
type browserTask struct {
	Device     string `json:"execution_device"`
	State      string `json:"preparation_state"`
	Execution  string `json:"execution_id"`
	Brand      string `json:"brand"`
	Issued     string `json:"dispatch_issued_at"`
	Parameters struct {
		Activity string `json:"activity_id"`
	} `json:"parameters"`
	Preview  string `json:"-"`
	Previews map[string]struct {
		Result struct {
			Preview string `json:"preview_sha256"`
		} `json:"result"`
	} `json:"_preparation_results"`
	Job *struct {
		browserJob
		Result *struct {
			Preview  string `json:"preview_sha256"`
			Activity string `json:"activity_id"`
			Total    int    `json:"total"`
		} `json:"result"`
		Claim   string `json:"claim_digest"`
		Capture string `json:"capture_digest"`
	} `json:"_browser_job"`
}

func browserSnapshot(payload, summary workspaceJSON) (browserTask, error) {
	var doc struct {
		Task browserTask `json:"task"`
	}
	var view struct {
		Device    string      `json:"execution_device"`
		State     string      `json:"preparation_state"`
		Execution string      `json:"execution_id"`
		Job       *browserJob `json:"browser_job"`
	}
	denied := fail("TASK_BINDING_CONFLICT", 409)
	if json.Unmarshal([]byte(summary), &view) != nil || json.Unmarshal([]byte(payload), &doc) != nil || doc.Task.Device != view.Device {
		return browserTask{}, denied
	}
	t := doc.Task
	if t.Device == "" {
		// Historical comparisons belong to drafts only and carry no dispatch ID.
		if t.Job != nil && (t.State != "DRAFT" || t.Job.Execution != "") || view.Job != nil && view.Job.Execution != "" {
			return t, denied
		}
		return t, nil
	}
	if t.Device != "browser" || t.State != "FROZEN" || view.State != t.State || t.Execution != view.Execution || t.Parameters.Activity == "" || len(t.Previews) != 1 {
		return t, denied
	}
	for key, entry := range t.Previews {
		if !validSHA256(key) || key != entry.Result.Preview {
			return t, denied
		}
		t.Preview = key
	}
	if (t.Job == nil) != (view.Job == nil) || t.Job != nil && (t.Job.browserJob != *view.Job || t.Job.Preview != t.Preview || t.Job.Activity != t.Parameters.Activity || t.Job.Execution == "" || t.Job.Execution != t.Execution || t.Job.Brand != t.Brand) {
		return t, denied
	}
	return t, nil
}

// P4 owns the original, capture and business result. Core checks the trusted
// workspace transition and mirrors only execution state in the same transaction.
func (a *App) syncBrowserExecution(tx *gorm.DB, s workspaceScope, row serviceTaskWorkspace, in replaceWorkspaceRequest) error {
	before, err := browserSnapshot(row.Payload, row.Summary)
	if err != nil {
		return err
	}
	next, err := browserSnapshot(workspaceJSON(in.Payload), workspaceJSON(in.Summary))
	if err != nil {
		return err
	}
	if before.Device == "" && next.Device == "" {
		return nil
	}
	denied := fail("TASK_BINDING_CONFLICT", 409)
	if before.Device == "" {
		if before.State != "DRAFT" || before.Job != nil || next.Execution != "" || next.Job != nil {
			return denied
		}
		return nil
	}
	if next.Device != before.Device || next.Brand != before.Brand || next.Parameters.Activity != before.Parameters.Activity || next.Preview != before.Preview || before.Execution != "" && before.Execution != next.Execution || before.Job != nil && next.Job == nil {
		return denied
	}
	if next.Execution == "" {
		return nil
	}
	bound, err := readActiveReviewBinding(tx, s.service, SharedTaskScope{ModuleID: s.module, BrandID: s.brand, ApplicationID: s.app, TaskID: row.TaskID})
	if err != nil {
		return err
	}
	if bound.EmployeeID != row.EmployeeID || bound.ExecutionID != next.Execution || bound.Report != "" {
		return denied
	}
	var ex Execution
	if err = lock(tx).Take(&ex, "id = ?", bound.ExecutionID).Error; err != nil {
		return err
	}
	if !bound.matchesExecution(ex) || ex.Kind != browserReviewKind || ex.ResourceID != "" || mapString(ex.Envelope, "task_type") != browserReviewType || ex.AccountRef != digest([]string{s.brand, releasedReviewShop(s.brand)}) {
		return denied
	}
	job := next.Job
	if job == nil {
		return nil
	}
	if job.Preparation != row.TaskID || job.Brand+"0S01" != releasedReviewShop(s.brand) || !ex.ExpiresAt.After(now()) {
		return denied
	}
	if before.Job == nil && job.Status != "QUEUED" {
		return denied
	}
	if before.Job != nil && armTerminal(ex.State) {
		// Only a matching terminal receipt is replayable. An expired execution
		// cannot acknowledge a late heartbeat, even with an identical payload.
		terminal := job.Status == ex.State || job.Status == "COMPLETED" && ex.State == "EXECUTION_COMPLETED"
		if terminal && before.Job.browserJob == job.browserJob && before.Job.Claim == job.Claim &&
			before.Job.Capture == job.Capture && digest(before.Job.Result) == digest(job.Result) {
			return nil
		}
		return denied
	}
	target := job.Status
	var expires *time.Time
	switch job.Status {
	case "QUEUED":
		if ex.State != "SCHEDULED" && ex.State != "QUEUED" {
			return denied
		}
		return nil
	case "RUNNING":
		if (ex.State != "QUEUED" && ex.State != "RUNNING") || !validSHA256(job.Claim) {
			return denied
		}
		until := time.Unix(job.Expires, 0).UTC()
		if !until.After(now()) {
			return denied
		}
		if until.After(ex.ExpiresAt) {
			until = ex.ExpiresAt
		}
		expires = &until
	case "COMPLETED":
		if ex.State != "RUNNING" || !validSHA256(job.Capture) || job.Result == nil || job.Result.Activity != job.Activity || job.Result.Preview != job.Preview || job.Result.Total != job.Total || job.Total < 1 || job.Total > 100000 || job.Read != job.Total {
			return denied
		}
		target = "EXECUTION_COMPLETED"
	case "FAILED", "CANCELLED":
		if ex.State != "RUNNING" && ex.State != "QUEUED" {
			return denied
		}
	default:
		return denied
	}
	if ex.State == "RUNNING" && (ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(now()) || job.Status != "CANCELLED" && before.Job.Claim != job.Claim) {
		return denied
	}
	if err := syncBrowserStore(tx, &ex, target); err != nil {
		return err
	}
	ex.State, ex.LeaseExpiresAt = target, expires
	ex.Revision++
	if err = saveRevision(tx, &ex); err != nil {
		return err
	}
	if before.Job.Status == job.Status {
		return nil
	}
	return auditExecution(tx, workspaceExecutionPrincipal(s), "automation.execution.browser", ex, "success", map[string]any{"state": target})
}

// A browser reads the shop without an employee resource, but the account is
// shared. Claim, workspace update and release must commit in one transaction.
func syncBrowserStore(tx *gorm.DB, ex *Execution, target string) error {
	if ex.Kind != browserReviewKind || ex.SourceApplication != "ops-p4-review" ||
		!anfActivityScope(ex.BrandID, mapString(ex.Envelope, "application_id")) ||
		mapString(ex.Envelope, "task_type") != browserReviewType ||
		ex.AccountRef != digest([]string{ex.BrandID, releasedReviewShop(ex.BrandID)}) || ex.ResourceID != "" {
		return fail("TASK_BINDING_CONFLICT", 409)
	}
	if ex.State == "QUEUED" && target != "RUNNING" {
		return nil
	}
	if ex.State != "RUNNING" && ex.State != "QUEUED" || target != "RUNNING" && !armTerminal(target) {
		return fail("LEASE_CONFLICT", 409)
	}
	if ex.Fence == 0 {
		// Earlier browser jobs did not reserve an account. A terminal report
		// from such a job must never release a later job's account.
		if target != "RUNNING" {
			return nil
		}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&AccountLock{AccountRef: ex.AccountRef}).Error; err != nil {
			return err
		}
		account, err := reviewClosureAccount(tx, *ex)
		if err != nil {
			return err
		}
		if account.ExecutionID != "" {
			return fail("REVIEW_STORE_BUSY", 409)
		}
		if account.Fence >= 9007199254740991 {
			return fail("FENCE_EXHAUSTED", 409)
		}
		account.ExecutionID = ex.ID
		account.Fence++
		ex.Fence = account.Fence
		return tx.Save(&account).Error
	}
	account, err := reviewClosureAccount(tx, *ex)
	if err != nil {
		return err
	}
	if ex.State != "RUNNING" || account.ExecutionID != ex.ID || account.Fence != ex.Fence {
		return fail("LEASE_CONFLICT", 409)
	}
	if target == "RUNNING" {
		return nil
	}
	account.ExecutionID = ""
	return tx.Save(&account).Error
}
