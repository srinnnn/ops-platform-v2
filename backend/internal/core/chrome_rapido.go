package core

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

// This marker is not a legacy collector capability. Only a registered Chrome
// principal can report it, and it conveys neither a grant nor a shop identity.
const chromeRapidoScope = "chrome_rapido_coupon"

func rapidoScope(brand, app string) bool {
	return brand == rapidoSITBrand && app == rapidoSITApplication
}

func (a *App) allowChromeRapido(tx *gorm.DB, employee string) error {
	if !a.Config.EmployeeDeviceBindings {
		return fail("PERMISSION_DENIED", 403)
	}
	return a.allowRapidoReview(tx, employee)
}

func (a *App) allowRapidoReview(tx *gorm.DB, employee string) error {
	if !a.Config.PortableReviewSessions || !a.registeredPilotScope(rapidoSITBrand, rapidoSITApplication) {
		return fail("PERMISSION_DENIED", 403)
	}
	actor := Principal{Kind: "employee", Subject: employee, EmployeeID: employee}
	for _, action := range []string{"view", "execute", "file.upload"} {
		if err := authorizeAccess(tx, actor, rapidoSITBrand, "P4", rapidoSITApplication, action, false); err != nil {
			return err
		}
	}
	return a.requirePortableReviewTrust(rapidoSITBrand, rapidoSITApplication)
}

func (a *App) pollChromeRapido(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	raw, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, 4096))
	var fields map[string]any
	if err != nil || !strictReceiptJSON(raw) || json.Unmarshal(raw, &fields) != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if len(fields) == 1 && fields["enabled"] == false {
		return reviewStartResponse(map[string]any{"available": false}), setReviewPresence(tx, p.ResourceID, false, nil)
	}
	challenge, _ := fields["code_challenge"].(string)
	if len(fields) != 2 || fields[chromeRapidoScope] != true || !validReviewSessionProof(challenge) {
		return nil, fail("REVIEW_DEVICE_OFFLINE", 409)
	}
	if err := a.allowChromeRapido(tx, p.EmployeeID); err != nil {
		return nil, err
	}
	return a.offerReviewStart(tx, p, challenge, []string{chromeRapidoScope}, serverRequestID(r))
}

// Ordinary challenge expiry allows renewal of the same offer. Only a strictly
// unclaimed, terminal offer may instead let this browser forget its assignment.
// Keep the original grant and execution intact so a lost response is replayable.
func (a *App) unclaimedCouponOffer(tx *gorm.DB, p Principal, challenge, requestID string) (any, error) {
	var g reviewSessionGrant
	// Lock in the same order as reviewQueue, redemption and claim.
	if err := lock(tx).Where("challenge = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND resource_id LIKE ?", challenge, p.EmployeeID, rapidoSITBrand, rapidoSITApplication, reviewStartPrefix+"%").Limit(1).Find(&g).Error; err != nil {
		return nil, err
	}
	if g.Challenge == "" {
		return nil, nil
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return nil, err
	}
	if !in.ChromeRapidoCoupon {
		return nil, nil
	}
	var ex Execution
	if err := lock(tx).Take(&ex, "id = ?", g.ExecutionID).Error; err != nil {
		return nil, err
	}
	terminal := ex.State == "CANCELLED" || ex.State == "EXPIRED" || ex.State == "QUEUED" && !ex.ExpiresAt.IsZero() && !ex.ExpiresAt.After(now())
	conflict := fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	if in.ScheduledReviews {
		var plan reviewSchedule
		if err := tx.Take(&plan, "execution_id = ? AND employee_id = ? AND task_id = ? AND brand_id = ? AND application_id = ?", ex.ID, g.EmployeeID, g.TaskID, g.BrandID, g.ApplicationID).Error; err != nil {
			return nil, err
		}
		if !matchingChromeDue(in, plan.DueAt) || plan.Status != "DISPATCHED" && !(ex.State == "CANCELLED" && contains([]string{"BLOCKED", "CANCELLED"}, plan.Status)) {
			return nil, nil
		}
		if plan.Status == "DISPATCHED" && ex.State == "QUEUED" && scheduledPickupExpired(plan, ex, now()) {
			terminal = true
		}
	}
	if !terminal {
		return nil, nil
	}
	device, err := a.reviewStartDevice(tx, g)
	if err != nil {
		return nil, err
	}
	if device.ResourceID != p.ResourceID || device.Generation != p.ResourceGeneration || ex.EmployeeID != g.EmployeeID ||
		ex.SourceApplication != "ops-p4-review" || ex.Kind != "EMPLOYEE_AGENT" || ex.BrandID != g.BrandID ||
		mapString(ex.Envelope, "application_id") != g.ApplicationID || mapString(ex.Envelope, "task_id") != g.TaskID ||
		ex.ResourceID != "" || ex.LeaseID != "" || ex.LeaseExpiresAt != nil || ex.Fence != 0 || ex.EventRevision != 0 ||
		ex.ResultRef != "" || ex.RecoveryRef != "" || ex.ClosureState != "" {
		return nil, conflict
	}
	var binding serviceTaskBinding
	if err := tx.Take(&binding, "id = ?", bindingID(a.Config.SharedWorkload.ServiceID, g.TaskID)).Error; err != nil {
		return nil, err
	}
	if !binding.matchesExecution(ex) || binding.ExecutionID != ex.ID || binding.Revoked {
		return nil, conflict
	}
	// Redeeming an offer registers a temporary resource, but does not lease a
	// shop. A missing resource, a stale rotation or any claim trace is ambiguous.
	var resource Resource
	if err := lock(tx).Where("id = ?", g.ResourceID).Limit(1).Find(&resource).Error; err != nil {
		return nil, err
	}
	if g.CredentialHash == nil && resource.ID != "" || g.CredentialHash != nil && (!validSHA256(*g.CredentialHash) || resource.ID != g.ResourceID || !reviewResourceMatches(resource, g)) {
		return nil, conflict
	}
	var traces int64
	for _, query := range []*gorm.DB{
		tx.Model(&Execution{}).Where("resource_id = ?", g.ResourceID),
		tx.Model(&ResourceEvent{}).Where("execution_id = ? OR sender = ?", ex.ID, digest([]any{g.ResourceID, int64(1)})),
		tx.Model(&AccountLock{}).Where("execution_id = ?", ex.ID),
		tx.Model(&reviewSessionGrant{}).Where("execution_id = ? AND challenge <> ?", ex.ID, challenge),
	} {
		if err := query.Count(&traces).Error; err != nil {
			return nil, err
		}
		if traces != 0 {
			return nil, conflict
		}
	}
	const code = "REVIEW_SESSION_APPROVAL_EXPIRED"
	body := map[string]any{
		"error":     map[string]any{"code": code, "message": code, "outcome": "NOT_APPLIED", "retryable": false, "request_id": requestID},
		"available": false, "unclaimed": true, "brand_id": g.BrandID, "application_id": g.ApplicationID, "task_id": g.TaskID, "execution_id": ex.ID,
		"binding_id": device.ID, "resource_generation": device.Generation,
	}
	if g.CredentialHash != nil {
		body["review_resource_id"] = resource.ID
		body["review_resource_generation"] = resource.Generation
	}
	return Result{Status: http.StatusGone, Headers: map[string]string{"Cache-Control": "no-store"}, Body: body}, nil
}

// All Rapido operations share a review envelope. Only the immutable workspace
// operation, already checked against its public identity, can select coupons.
func (a *App) checkChromeRapidoStart(tx *gorm.DB, b employeeDeviceBinding, in reviewStart) error {
	chrome, err := chromeDevice(tx, b)
	if err != nil {
		return err
	}
	if !chrome && !in.ChromeRapidoCoupon && !rapidoScope(in.BrandID, in.ApplicationID) && in.DueAt == "" {
		return nil
	}
	if !chrome || !in.ChromeRapidoCoupon || !rapidoScope(in.BrandID, in.ApplicationID) {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := a.checkRapidoCoupon(tx, b.EmployeeID, in.TaskID, in.ExecutionID, &in); err != nil {
		return err
	}
	if !in.ScheduledReviews {
		var scheduled int64
		if err := tx.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Count(&scheduled).Error; err != nil {
			return err
		}
		if scheduled != 0 || in.DueAt != "" {
			return fail("REVIEW_SCHEDULE_CONFLICT", 409)
		}
	}
	return nil
}

func matchingChromeDue(in reviewStart, due time.Time) bool {
	confirmed, err := time.Parse(time.RFC3339Nano, in.DueAt)
	return err == nil && confirmed.Equal(due)
}

// The Functions lease check receives the original device only for an explicitly
// approved coupon. A manual Rapido grant is never upgraded to a Chrome grant.
func (a *App) chromeRapidoLease(tx *gorm.DB, ex Execution, res Resource) (employeeDeviceBinding, error) {
	var b employeeDeviceBinding
	var g reviewSessionGrant
	err := tx.Take(&g, "execution_id = ? AND resource_id = ? AND credential_hash IS NOT NULL", ex.ID, res.ID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return b, fail("PERMISSION_DENIED", 403)
	}
	if err != nil {
		return b, err
	}
	if g.EmployeeID != ex.EmployeeID || g.BrandID != ex.BrandID || g.ApplicationID != rapidoSITApplication || g.TaskID != mapString(ex.Envelope, "task_id") {
		return b, fail("PERMISSION_DENIED", 403)
	}
	return a.reviewStartDevice(tx, g)
}

type couponBinding struct {
	TaskID             string `json:"task_id"`
	EmployeeID         string `json:"employee_id"`
	ExecutionID        string `json:"execution_id"`
	BrandID            string `json:"brand_id"`
	App                string `json:"application_id"`
	Device             string `json:"binding_id"`
	Generation         int64  `json:"binding_generation"`
	Resource           string `json:"resource_id"`
	ResourceGeneration int64  `json:"resource_generation"`
	Lease              string `json:"lease_id"`
	Fence              int64  `json:"fencing_token"`
}

func (a *App) checkRapidoCoupon(tx *gorm.DB, employee, task, execution string, in *reviewStart) error {
	if err := a.allowChromeRapido(tx, employee); err != nil {
		return err
	}
	row, ok := a.registeredPilotWorkspace(tx, rapidoSITBrand, rapidoSITApplication, task, employee)
	if !ok {
		return fail("PERMISSION_DENIED", 403)
	}
	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ? AND employee_id = ?", execution, employee).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	return validateCouponDispatch(row.Payload, ex, in)
}

func validateCouponDispatch(payload workspaceJSON, ex Execution, in *reviewStart) error {
	var doc struct {
		Task struct {
			Operation   string `json:"operation"`
			Brand       string `json:"brand"`
			Version     string `json:"summary_version"`
			ExecutionID string `json:"execution_id"`
			IssuedAt    string `json:"dispatch_issued_at"`
			Submission  struct {
				Attempted bool       `json:"attempted"`
				Key       string     `json:"key"`
				Due       *time.Time `json:"due_at"`
			} `json:"_execution_submission"`
			Started bool            `json:"review_started"`
			Binding *couponBinding  `json:"_chrome_coupon_binding"`
			Stop    json.RawMessage `json:"_chrome_coupon_stop"`
		} `json:"task"`
	}
	denied := fail("PERMISSION_DENIED", 403)
	if json.Unmarshal([]byte(payload), &doc) != nil {
		return denied
	}
	task := doc.Task
	issued, err := time.Parse(time.RFC3339Nano, task.IssuedAt)
	if task.Operation != "coupon" || task.Brand != "RAPIDO" || task.Version != reviewCollectionVersion || !task.Submission.Attempted ||
		task.Submission.Key != mapString(ex.Envelope, "task_id") || task.ExecutionID != "" && task.ExecutionID != ex.ID ||
		err != nil || issued.After(now()) || task.IssuedAt != mapString(ex.Envelope, "issued_at") {
		return denied
	}
	if in != nil && (in.ScheduledReviews != (task.Submission.Due != nil) || task.Submission.Due != nil && !matchingChromeDue(*in, *task.Submission.Due)) {
		return fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	if !task.Started && task.Binding == nil && len(task.Stop) == 0 {
		return nil
	}
	if !task.Started || task.Binding == nil || task.ExecutionID != ex.ID || !strings.HasPrefix(ex.ResourceID, reviewStartPrefix) || ex.Fence < 1 || ex.LeaseID == "" {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	if in != nil && *task.Binding != (couponBinding{in.TaskID, ex.EmployeeID, ex.ID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, ex.ResourceID, 1, ex.LeaseID, ex.Fence}) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	return nil
}

// Serialize an owner's Chrome approval with the legacy manual capture path.
// Whichever locks the workspace first establishes who may record the capture.
func guardCouponWrite(tx *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, payload workspaceJSON) error {
	if _, err := findWorkspace(lock(tx).Select("sequence_id"), scope, row.TaskID); err != nil {
		return err
	}
	var g reviewSessionGrant
	err := tx.Take(&g, "task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND resource_id LIKE ?", row.TaskID, row.EmployeeID, scope.brand, scope.app, reviewStartPrefix+"%").Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return err
	}
	var ex Execution
	if err := tx.Take(&ex, "id = ? AND employee_id = ?", g.ExecutionID, g.EmployeeID).Error; err != nil {
		return err
	}
	return validateCouponDispatch(payload, ex, &in)
}

func (a *App) readChromeRapidoAssignment(tx *gorm.DB, r *http.Request, expected reviewSessionGrant) (any, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	generation, parseErr := strconv.ParseInt(q.Get("resource_generation"), 10, 64)
	if err != nil || parseErr != nil || generation < 1 || len(q) != 2 || len(q["binding_id"]) != 1 || len(q["resource_generation"]) != 1 || !validID(q.Get("binding_id")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var g reviewSessionGrant
	if err := authorizationLookup(tx.Take(&g, "execution_id = ? AND task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND resource_id LIKE ?", expected.ExecutionID, expected.TaskID, expected.EmployeeID, expected.BrandID, expected.ApplicationID, reviewStartPrefix+"%").Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return nil, err
	}
	if in.BindingID != q.Get("binding_id") || in.Generation != generation || !in.ChromeRapidoCoupon {
		return nil, fail("REVIEW_START_CONFLICT", 409)
	}
	if _, err := a.reviewStartDevice(tx, g); err != nil {
		return nil, err
	}
	if err := checkReviewSessionLogin(tx, g); err != nil {
		return nil, err
	}
	return reviewStartResponse(in), nil
}

// Functions pins the verified stop on the exact workspace revision. Recheck
// the latest human-reviewed result at receipt time and again before release.
// The initial capture in payload.archive.output is never the reviewed output.
func (a *App) verifyChromeCouponStop(tx *gorm.DB, ex Execution, proof reviewClosureProof) error {
	if !rapidoScope(ex.BrandID, mapString(ex.Envelope, "application_id")) || !strings.HasPrefix(ex.ResourceID, reviewStartPrefix) {
		return nil
	}
	mismatch := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	task := mapString(ex.Envelope, "task_id")
	if proof.ResultID != task || proof.Failure != "" {
		return mismatch
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: ex.BrandID, app: proof.ApplicationID}
	var row serviceTaskWorkspace
	if err := authorizationLookup(lock(tx).Select("payload", "summary").Take(&row, "task_key = ? AND employee_id = ? AND task_id = ?", scope.key("task", task), ex.EmployeeID, task).Error, "REVIEW_CLOSURE_RESULT_MISMATCH", 409); err != nil {
		return err
	}
	type revisionArchive struct {
		Revision int64 `json:"revision"`
		reviewCollectionArchivePhase
	}
	var doc struct {
		Task struct {
			Archives []revisionArchive      `json:"coupon_review_archives"`
			Pending  json.RawMessage        `json:"coupon_review_pending"`
			Fact     reviewCollectionResult `json:"review_result"`
			Result   struct {
				Complete bool   `json:"complete"`
				Outcome  string `json:"outcome"`
			} `json:"coupon_review_result"`

			Proof       string `json:"_chrome_coupon_stop"`
			ExecutionID string `json:"execution_id"`
			Revision    int64  `json:"coupon_review_revision"`
		} `json:"task"`
	}
	var summary struct {
		ExecutionID string                 `json:"execution_id"`
		Revision    int64                  `json:"coupon_review_revision"`
		Result      reviewCollectionResult `json:"review_result"`
		Archive     struct {
			State  string          `json:"state"`
			Output revisionArchive `json:"output"`
		} `json:"file_archive"`
	}
	if json.Unmarshal([]byte(row.Payload), &doc) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil ||
		doc.Task.Proof != proof.ProofSHA256 || doc.Task.ExecutionID != ex.ID || summary.ExecutionID != ex.ID ||
		summary.Revision < 1 || doc.Task.Revision != summary.Revision ||
		len(doc.Task.Pending) != 0 || int64(len(doc.Task.Archives)) != summary.Revision || doc.Task.Fact != summary.Result ||
		!doc.Task.Result.Complete || doc.Task.Result.Outcome != summary.Result.Outcome ||
		!summary.Result.Complete || !contains([]string{"PASS", "FAIL"}, summary.Result.Outcome) || summary.Result.ResultSHA256 != proof.ResultSHA256 ||
		summary.Archive.State != "VERIFIED" {
		return mismatch
	}
	for _, latest := range []revisionArchive{summary.Archive.Output, doc.Task.Archives[summary.Revision-1]} {
		if latest.Revision != summary.Revision || latest.State != "VERIFIED" || len(latest.Files) != 1 ||
			latest.Files[0] != (reviewCollectionArchiveFile{FileID: proof.OutputFileID, SHA256: proof.OutputSHA256}) {
			return mismatch
		}
	}
	return nil
}
