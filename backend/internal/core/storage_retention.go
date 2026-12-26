package core

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	DefaultDraftRetentionDays         = 3
	DefaultDetailAndFileRetentionDays = 180
	DefaultStorageRetentionBatchLimit = 200

	RetentionLifecycleDraft        = "DRAFT"
	RetentionLifecycleCommitted    = "COMMITTED"
	RetentionLifecycleTerminal     = "TERMINAL"
	WorkspaceRetentionActive       = "ACTIVE"
	WorkspaceRetentionDetailPruned = "DETAIL_PRUNED"
	WorkspaceRetentionDraftDeleted = "DRAFT_DELETED"
	FileRetentionActive            = "ACTIVE"
	FileRetentionPurgePendingFile  = "PURGE_PENDING_FILE"
	FileRetentionPurged            = "PURGED"
	PurgeReasonDraftExpired        = "DRAFT_EXPIRED"
	PurgeReasonRetentionExpired    = "RETENTION_EXPIRED"
)

type StorageRetentionConfig struct {
	DraftTTLDays             int  `json:"draft_ttl_days"`
	DetailAndFileTTLDays     int  `json:"detail_and_file_ttl_days"`
	BatchLimit               int  `json:"batch_limit"`
	AutoPruneEnabled         bool `json:"auto_prune_enabled"`
	AutoPruneIntervalSeconds int  `json:"auto_prune_interval_seconds"`
}

func EffectiveStorageRetention(cfg Config) (StorageRetentionConfig, error) {
	var c StorageRetentionConfig
	if cfg.StorageRetention != nil {
		c = *cfg.StorageRetention
	}
	if c.DraftTTLDays == 0 {
		c.DraftTTLDays = DefaultDraftRetentionDays
	}
	if c.DetailAndFileTTLDays == 0 {
		c.DetailAndFileTTLDays = DefaultDetailAndFileRetentionDays
	}
	if c.BatchLimit == 0 {
		c.BatchLimit = DefaultStorageRetentionBatchLimit
	}
	if c.AutoPruneIntervalSeconds == 0 {
		c.AutoPruneIntervalSeconds = 86400
	}
	if c.DraftTTLDays < 1 || c.DetailAndFileTTLDays < c.DraftTTLDays || c.BatchLimit < 1 || c.BatchLimit > 5000 ||
		c.AutoPruneIntervalSeconds < 0 || c.AutoPruneEnabled && c.AutoPruneIntervalSeconds < 60 {
		return StorageRetentionConfig{}, errors.New("STORAGE_RETENTION_CONFIG_INVALID")
	}
	return c, nil
}

type StorageRetentionPruneOptions struct {
	DryRun     bool
	Now        func() time.Time
	BatchLimit int
}

type StorageRetentionReport struct {
	DryRun                       bool      `json:"dry_run"`
	EvaluatedAt                  time.Time `json:"evaluated_at"`
	DraftTTLDays                 int       `json:"draft_ttl_days"`
	DetailAndFileTTLDays         int       `json:"detail_and_file_ttl_days"`
	ScannedWorkspaces            int       `json:"scanned_workspaces"`
	EligibleDrafts               int       `json:"eligible_drafts"`
	PrunedDrafts                 int       `json:"pruned_drafts"`
	EligibleDetailPrunes         int       `json:"eligible_detail_prunes"`
	PrunedDetails                int       `json:"pruned_details"`
	EligibleFiles                int       `json:"eligible_files"`
	PurgedFiles                  int       `json:"purged_files"`
	RetriedPendingFiles          int       `json:"retried_pending_files"`
	ReclaimedBytes               int64     `json:"reclaimed_bytes"`
	ProtectedInflightCount       int       `json:"protected_inflight_count"`
	SkippedUnverifiedTimeCount   int       `json:"skipped_unverified_time_count"`
	SkippedSharedStorageKeyCount int       `json:"skipped_shared_storage_key_count"`
	PendingFileFailures          int       `json:"pending_file_failures"`
}

func newRetentionRecord(row serviceTaskWorkspace, s workspaceScope, policy StorageRetentionConfig, at time.Time) WorkspaceRetentionRecord {
	return WorkspaceRetentionRecord{
		TaskKey: row.TaskKey, ModuleID: s.module, ApplicationID: s.app, BrandID: s.brand, TaskID: row.TaskID, EmployeeID: row.EmployeeID,
		LifecycleState: RetentionLifecycleDraft, RetentionState: WorkspaceRetentionActive, CreatedAt: at, UpdatedAt: at,
		DraftTTLDays: policy.DraftTTLDays, DetailTTLDays: policy.DetailAndFileTTLDays,
	}
}

func (rec *WorkspaceRetentionRecord) advance(state string, at time.Time) {
	if state != RetentionLifecycleCommitted && state != RetentionLifecycleTerminal {
		return
	}
	if rec.CommittedAt == nil {
		rec.CommittedAt = &at
	}
	if rec.LifecycleState == RetentionLifecycleDraft {
		rec.LifecycleState = RetentionLifecycleCommitted
	}
	if state == RetentionLifecycleTerminal {
		rec.LifecycleState = state
		if rec.TerminalAt == nil {
			rec.TerminalAt = &at
		}
	}
}

func (rec WorkspaceRetentionRecord) scoped(tx *gorm.DB) *gorm.DB {
	return tx.Where("brand_id = ? AND module_id = ? AND application_id = ? AND task_id = ?", rec.BrandID, rec.ModuleID, rec.ApplicationID, rec.TaskID)
}

// Execution has no task_id column. Match the Core envelope as well as direct
// binding and schedule references, including older attempts on the same task.
func (rec WorkspaceRetentionRecord) executions(tx *gorm.DB, ids []string, write bool) ([]Execution, error) {
	path := "json_extract(envelope, '$.task_id')"
	switch tx.Dialector.Name() {
	case "postgres":
		path = "(envelope::jsonb ->> 'task_id')"
	case "mysql":
		path = "JSON_UNQUOTE(JSON_EXTRACT(envelope, '$.task_id'))"
	}
	q := tx.Where("id IN ? OR (brand_id = ? AND (id = ? OR "+path+" = ?))", ids, rec.BrandID, rec.TaskID, rec.TaskID)
	if write {
		q = lock(q)
	}
	var rows []Execution
	err := q.Select("id", "state", "lease_expires_at", "created_at", "employee_id", "brand_id", "envelope").Order("id").Find(&rows).Error
	return rows, err
}

func trackWorkspace(tx *gorm.DB, cfg Config, s workspaceScope, row serviceTaskWorkspace, create bool) error {
	installed, err := retentionInstalled(tx)
	if err != nil || !installed {
		return err
	}
	policy, err := EffectiveStorageRetention(cfg)
	if err != nil {
		return err
	}
	at := now()
	var rec WorkspaceRetentionRecord
	result := lock(tx).Where("task_key = ?", row.TaskKey).Find(&rec)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		rec = newRetentionRecord(row, s, policy, at)
		// A legacy row has no evidence that it was an unsubmitted draft.
		if !create {
			rec.advance(RetentionLifecycleCommitted, at)
		}
	} else if rec.RetentionState == WorkspaceRetentionDetailPruned {
		return fail("TASK_WORKSPACE_RETENTION_PRUNED", 409)
	} else if create || rec.RetentionState != WorkspaceRetentionActive {
		return fail("TASK_WORKSPACE_ID_CONFLICT", 409)
	}
	rec.UpdatedAt = at
	var hint struct {
		Lifecycle string `json:"retention_lifecycle"`
		Task      struct {
			Lifecycle string `json:"retention_lifecycle"`
		} `json:"task"`
	}
	// A legacy task field of another type must not suppress a valid top-level hint.
	var typeErr *json.UnmarshalTypeError
	if err := json.Unmarshal([]byte(row.Payload), &hint); err == nil || errors.As(err, &typeErr) {
		rec.advance(hint.Lifecycle, at)
		rec.advance(hint.Task.Lifecycle, at)
	}
	var bindings []serviceTaskBinding
	if err := rec.scoped(tx).Find(&bindings).Error; err != nil {
		return err
	}
	var ids []string
	for _, b := range bindings {
		rec.advance(RetentionLifecycleCommitted, at)
		if b.ExecutionID != "" {
			ids = append(ids, b.ExecutionID)
		}
	}
	execs, err := rec.executions(tx, ids, false)
	if err != nil {
		return err
	}
	terminal := len(execs) > 0
	for _, ex := range execs {
		rec.advance(RetentionLifecycleCommitted, at)
		terminal = terminal && armTerminal(ex.State)
	}
	if terminal {
		rec.advance(RetentionLifecycleTerminal, at)
	}
	if result.RowsAffected == 0 {
		return tx.Create(&rec).Error
	}
	return tx.Model(&rec).Select("UpdatedAt", "LifecycleState", "CommittedAt", "TerminalAt").UpdateColumns(&rec).Error
}

func expiredFile(tx *gorm.DB, id string) (*FileRetentionRecord, error) {
	installed, err := retentionInstalled(tx)
	if err != nil || !installed {
		return nil, err
	}
	var record FileRetentionRecord
	res := tx.Where("file_id = ? AND retention_state IN ?", id, []string{FileRetentionPurged, FileRetentionPurgePendingFile}).Find(&record)
	if res.Error != nil || res.RowsAffected == 0 {
		return nil, res.Error
	}
	return &record, nil
}

func checkFileRetention(tx *gorm.DB, id string) error {
	row, err := expiredFile(tx, id)
	if err != nil {
		return err
	}
	if row != nil {
		return fail("FILE_RETENTION_EXPIRED", http.StatusGone)
	}
	return nil
}

// A historical workspace only carries a digest of its scope. Never associate a
// same-named task by ID alone, or infer a draft from missing history.
func legacyRetentionScope(tx *gorm.DB, cfg Config, row serviceTaskWorkspace) (workspaceScope, error) {
	matches := func(s workspaceScope) bool {
		return s.key("task", row.TaskID) == row.TaskKey && s.key("employee", row.EmployeeID) == row.EmployeeScope
	}
	var bindings []serviceTaskBinding
	if err := tx.Where("task_id = ? AND employee_id = ?", row.TaskID, row.EmployeeID).Find(&bindings).Error; err != nil {
		return workspaceScope{}, err
	}
	for _, b := range bindings {
		s := workspaceScope{service: b.ServiceID, module: b.ModuleID, app: b.ApplicationID, brand: b.BrandID, report: b.Report}
		if matches(s) {
			return s, nil
		}
	}
	if w := cfg.SharedWorkload; w != nil {
		for _, scope := range w.WorkspaceScopes {
			s := workspaceScope{service: w.ServiceID, module: scope.ModuleID, app: scope.ApplicationID, brand: scope.BrandID, report: scope.Report}
			if matches(s) {
				return s, nil
			}
		}
		var files []FileRecord
		if err := tx.Select("module_id", "application_id", "brand_id").Where("task_id = ? AND created_by = ?", row.TaskID, row.EmployeeID).Find(&files).Error; err != nil {
			return workspaceScope{}, err
		}
		for _, f := range files {
			s := workspaceScope{service: w.ServiceID, module: f.ModuleID, app: f.ApplicationID, brand: f.BrandID}
			if matches(s) {
				return s, nil
			}
		}
		s := workspaceScope{service: w.ServiceID, module: legacyWorkspaceScope.module, app: legacyWorkspaceScope.application, brand: legacyWorkspaceScope.brand}
		if matches(s) {
			return s, nil
		}
	}
	return workspaceScope{}, nil
}

type retentionRun struct {
	StorageRetentionReport
	cfg                      Config
	policy                   StorageRetentionConfig
	schedules, notifications bool
}

func (r *retentionRun) query(tx *gorm.DB) *gorm.DB {
	if r.DryRun {
		return tx
	}
	return lock(tx)
}

// Replay keys are permanent and have no expiry column. The linked receipt
// distinguishes an unresolved operation from an already completed replay.
func (r *retentionRun) unresolved(tx *gorm.DB, rec WorkspaceRetentionRecord, row serviceTaskWorkspace) (bool, error) {
	input := receiptRequest{EmployeeID: row.EmployeeID, OperationType: "file.upload", IdempotencyKey: row.IdempotencyKey, scopeParts: []string{rec.BrandID}}
	input.hashScope()
	var keys []OperationReplayKey
	if err := r.query(tx).Where("employee_id = ? AND (idempotency_key_hash IN ? OR operation_id_hash IN ? OR request_hash = ? OR scope_hash = ?)",
		row.EmployeeID, []string{input.IdempotencyKeyHash, textHash(row.IdempotencyKey)}, []string{receiptOperationHash(row.TaskID), receiptOperationHash(row.IdempotencyKey)}, row.RequestSHA256, row.TaskKey).Find(&keys).Error; err != nil {
		return false, err
	}
	for _, key := range keys {
		var receipt OperationReceipt
		res := r.query(tx).Where("operation_id_hash = ?", key.OperationIDHash).Find(&receipt)
		if res.Error != nil {
			return false, res.Error
		}
		if res.RowsAffected == 0 {
			var archive OperationReceiptArchive
			if err := tx.Where("operation_id_hash = ?", key.OperationIDHash).Find(&archive).Error; err != nil {
				return false, err
			}
			receipt.State = archive.State
		}
		if receipt.State != receiptCommitted && receipt.State != receiptNotApplied {
			return true, nil
		}
	}
	return false, nil
}

type retentionFacts struct {
	linked, busy  bool
	lastExecution time.Time
}

func (r *retentionRun) inspect(tx *gorm.DB, rec WorkspaceRetentionRecord, row serviceTaskWorkspace) (retentionFacts, error) {
	var facts retentionFacts
	var ids []string
	var bindings []serviceTaskBinding
	if err := rec.scoped(r.query(tx)).Find(&bindings).Error; err != nil {
		return facts, err
	}
	for _, b := range bindings {
		facts.linked = true
		if b.EmployeeID != row.EmployeeID {
			facts.busy = true
		}
		if b.ExecutionID != "" {
			ids = append(ids, b.ExecutionID)
		}
	}
	if r.schedules {
		var schedules []reviewSchedule
		if err := r.query(tx).Where("brand_id = ? AND application_id = ? AND task_id = ?", rec.BrandID, rec.ApplicationID, row.TaskID).Find(&schedules).Error; err != nil {
			return facts, err
		}
		for _, s := range schedules {
			if s.Status != "CANCELLED" && s.Status != "DISPATCHED" && s.Status != "BLOCKED" {
				facts.busy = true
			}
			if s.ExecutionID != "" {
				ids = append(ids, s.ExecutionID)
			}
		}
	}
	execs, err := rec.executions(tx, ids, !r.DryRun)
	if err != nil {
		return facts, err
	}
	for _, ex := range execs {
		facts.linked = true
		if !armTerminal(ex.State) || ex.LeaseExpiresAt != nil && ex.LeaseExpiresAt.After(r.EvaluatedAt) ||
			ex.BrandID != rec.BrandID || ex.EmployeeID != rec.EmployeeID || ex.CreatedAt.IsZero() {
			facts.busy = true
		}
		if app := mapString(ex.Envelope, "application_id"); app != "" && app != rec.ApplicationID {
			facts.busy = true
		}
		if task := mapString(ex.Envelope, "task_id"); task != "" && task != row.TaskID {
			facts.busy = true
		}
		if ex.CreatedAt.After(facts.lastExecution) {
			facts.lastExecution = ex.CreatedAt
		}
		if !slices.Contains(ids, ex.ID) {
			ids = append(ids, ex.ID)
		}
	}
	// An execution referenced by a binding but absent from the ledger is unresolved.
	for _, id := range ids {
		if !slices.ContainsFunc(execs, func(ex Execution) bool { return ex.ID == id }) {
			facts.busy = true
		}
	}
	if r.notifications && len(ids) > 0 {
		var notification TaskNotification
		res := r.query(tx).Select("id").Where("execution_id IN ? AND status IN ?", ids, []string{"PENDING", advancePending, "CLAIMED", "AWAITING", "UNKNOWN"}).Limit(1).Find(&notification)
		if res.Error != nil {
			return facts, res.Error
		}
		if res.RowsAffected > 0 {
			facts.busy = true
		}
	}
	if !facts.busy {
		facts.busy, err = r.unresolved(tx, rec, row)
	}
	return facts, err
}

// Avoid duration overflow for very large retention settings.
func (r *retentionRun) due(t time.Time, days int) bool {
	return !t.IsZero() && days > 0 && days <= r.EvaluatedAt.Year()*366 && !t.After(r.EvaluatedAt.AddDate(0, 0, -days))
}

func (r *retentionRun) evaluate(tx *gorm.DB, row serviceTaskWorkspace) ([]FileRetentionRecord, error) {
	var rec WorkspaceRetentionRecord
	res := r.query(tx).Where("task_key = ?", row.TaskKey).Find(&rec)
	if res.Error != nil {
		return nil, res.Error
	}
	legacy := res.RowsAffected == 0
	if legacy {
		s, err := legacyRetentionScope(tx, r.cfg, row)
		if err != nil {
			return nil, err
		}
		if s.module == "" {
			r.SkippedUnverifiedTimeCount++
			return nil, nil
		}
		rec = newRetentionRecord(row, s, r.policy, r.EvaluatedAt)
		rec.LifecycleState = RetentionLifecycleCommitted
	}
	if rec.RetentionState != WorkspaceRetentionActive {
		return nil, nil
	}
	if rec.EmployeeID != row.EmployeeID || rec.TaskID != row.TaskID || rec.BrandID == "" || rec.ApplicationID == "" || rec.ModuleID == "" {
		return nil, errRetentionPartial
	}
	draft := rec.LifecycleState == RetentionLifecycleDraft
	if draft && !r.due(rec.UpdatedAt, r.DraftTTLDays) {
		if rec.UpdatedAt.IsZero() {
			r.SkippedUnverifiedTimeCount++
		}
		return nil, nil
	}
	facts, err := r.inspect(tx, rec, row)
	if err != nil {
		return nil, err
	}
	if facts.busy || draft && (facts.linked || rec.CommittedAt != nil || rec.TerminalAt != nil) {
		r.ProtectedInflightCount++
		if draft && !r.DryRun {
			rec.advance(RetentionLifecycleCommitted, r.EvaluatedAt)
			return nil, tx.Model(&rec).Select("LifecycleState", "CommittedAt").UpdateColumns(&rec).Error
		}
		return nil, nil
	}
	var files []FileRecord
	if err := rec.scoped(r.query(tx)).Order("id").Find(&files).Error; err != nil {
		return nil, err
	}
	var latest time.Time
	for _, f := range files {
		if f.CreatedBy != row.EmployeeID {
			r.ProtectedInflightCount++
			return nil, nil
		}
		if f.CreatedAt.After(latest) {
			latest = f.CreatedAt
		}
	}
	if draft {
		r.EligibleDrafts++
	} else {
		at := facts.lastExecution
		if rec.TerminalAt != nil {
			at = *rec.TerminalAt
		} else if at.IsZero() {
			at = latest
		}
		if at.IsZero() || rec.LifecycleState != RetentionLifecycleCommitted && rec.LifecycleState != RetentionLifecycleTerminal {
			r.SkippedUnverifiedTimeCount++
			return nil, nil
		}
		if !r.due(at, r.DetailAndFileTTLDays) {
			return nil, nil
		}
		rec.advance(RetentionLifecycleTerminal, at)
		r.EligibleDetailPrunes++
	}
	var pending []FileRetentionRecord
	reason, action := PurgeReasonRetentionExpired, "storage.retention.detail_and_file_pruned"
	if draft {
		reason, action = PurgeReasonDraftExpired, "storage.retention.draft_pruned"
	}
	for _, f := range files {
		var old FileRetentionRecord
		res := r.query(tx).Where("file_id = ?", f.ID).Find(&old)
		if res.Error != nil {
			return nil, res.Error
		}
		if res.RowsAffected > 0 && old.RetentionState != FileRetentionActive {
			continue
		}
		pending = append(pending, FileRetentionRecord{
			FileID: f.ID, StorageKey: f.StorageKey, BrandID: f.BrandID, ModuleID: f.ModuleID, ApplicationID: f.ApplicationID, TaskID: f.TaskID,
			RetentionState: FileRetentionPurgePendingFile, PurgeReason: reason, OriginalSize: f.Size, OriginalSHA256: f.SHA256,
		})
	}
	r.EligibleFiles += len(pending)
	if r.DryRun {
		for _, f := range pending {
			shared, err := sharedStorageKey(tx, f)
			if err != nil {
				return nil, err
			}
			if shared {
				r.SkippedSharedStorageKeyCount++
			}
		}
		return nil, nil
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "storage-retention"}, action, rec.BrandID, rec.ApplicationID, "success", map[string]any{
		"task_id": row.TaskID, "task_key": row.TaskKey, "revision": row.Revision, "file_count": len(pending), "purge_reason": reason, "evaluated_at": r.EvaluatedAt,
	}); err != nil {
		return nil, err
	}
	writeFiles := func() error {
		if len(pending) == 0 {
			return nil
		}
		return tx.Clauses(clause.OnConflict{UpdateAll: true}).CreateInBatches(&pending, 100).Error
	}
	current := tx.Model(&serviceTaskWorkspace{}).Where("sequence_id = ? AND revision = ?", row.SequenceID, row.Revision)
	if draft {
		if err := writeFiles(); err != nil {
			return nil, err
		}
		res = current.Delete(&serviceTaskWorkspace{})
		rec.RetentionState = WorkspaceRetentionDraftDeleted
	} else {
		placeholder, err := json.Marshal(map[string]any{"retention_state": WorkspaceRetentionDetailPruned, "pruned_at": r.EvaluatedAt.Format(time.RFC3339), "retention_days": r.DetailAndFileTTLDays, "summary_preserved": true})
		if err != nil {
			return nil, err
		}
		res = current.UpdateColumns(map[string]any{"payload": string(placeholder), "revision": gorm.Expr("revision + 1")})
		rec.RetentionState, rec.DetailPrunedAt = WorkspaceRetentionDetailPruned, &r.EvaluatedAt
	}
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected != 1 {
		return nil, fail("TASK_WORKSPACE_REVISION_CONFLICT", 409)
	}
	rec.UpdatedAt = r.EvaluatedAt
	if legacy {
		err = tx.Create(&rec).Error
	} else {
		err = tx.Model(&rec).UpdateColumns(&rec).Error
	}
	if err != nil {
		return nil, err
	}
	if !draft {
		if err = writeFiles(); err != nil {
			return nil, err
		}
	}
	return pending, nil
}

func sharedStorageKey(tx *gorm.DB, f FileRetentionRecord) (bool, error) {
	var count int64
	err := tx.Model(&FileRecord{}).Where("storage_key = ? AND id <> ?", f.StorageKey, f.FileID).
		Where("NOT EXISTS (SELECT 1 FROM file_retention_records fr WHERE fr.file_id = file_records.id AND fr.storage_key = file_records.storage_key AND fr.retention_state IN ?)", []string{FileRetentionPurged, FileRetentionPurgePendingFile}).Count(&count).Error
	return count > 0, err
}

func removeRetentionFile(cfg Config, f FileRetentionRecord) (int64, error) {
	if !validUploadKey(f.StorageKey) {
		return 0, errors.New("UNSAFE_STORAGE_PATH")
	}
	root, err := (&App{Config: cfg}).openFileUploadRoot()
	if err != nil {
		return 0, err
	}
	defer root.Close()
	info, err := root.Lstat(f.StorageKey)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() || info.Size() != f.OriginalSize {
		return 0, errors.New("FILE_INTEGRITY_ERROR")
	}
	err = root.Remove(f.StorageKey)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// Separate transaction: a pending marker (and its audit) must already be
// durable before touching storage. Serialize competing retries on the marker.
func (r *retentionRun) purge(db *gorm.DB, id string) error {
	var shared, failed, purged bool
	var reclaimed int64
	err := coreTransaction(db, func(tx *gorm.DB) error {
		var f FileRetentionRecord
		res := lock(tx).Where("file_id = ? AND retention_state = ?", id, FileRetentionPurgePendingFile).Find(&f)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		var owner FileRecord
		res = lock(tx).Where("id = ?", f.FileID).Find(&owner)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 || f.StorageKey != owner.StorageKey || f.BrandID != owner.BrandID || f.ModuleID != owner.ModuleID ||
			f.ApplicationID != owner.ApplicationID || f.TaskID != owner.TaskID || f.OriginalSize != owner.Size || f.OriginalSHA256 != owner.SHA256 {
			failed = true
			return nil
		}
		var err error
		shared, err = sharedStorageKey(tx, f)
		if err != nil {
			return err
		}
		if !shared {
			reclaimed, err = removeRetentionFile(r.cfg, f)
			if err != nil {
				failed = true
				return nil
			}
		}
		purged = true
		return tx.Model(&f).Updates(map[string]any{"retention_state": FileRetentionPurged, "purged_at": r.EvaluatedAt}).Error
	})
	if err != nil {
		return err
	}
	if failed {
		r.PendingFileFailures++
	}
	if shared {
		r.SkippedSharedStorageKeyCount++
	}
	if purged {
		r.PurgedFiles++
		r.ReclaimedBytes += reclaimed
	}
	return nil
}

func PruneStorageRetention(ctx context.Context, cfg Config, db *gorm.DB, opts StorageRetentionPruneOptions) (StorageRetentionReport, error) {
	policy, err := EffectiveStorageRetention(cfg)
	if err != nil {
		return StorageRetentionReport{}, err
	}
	if opts.BatchLimit < 0 || opts.BatchLimit > 5000 {
		return StorageRetentionReport{}, errors.New("STORAGE_RETENTION_CONFIG_INVALID")
	}
	if opts.BatchLimit > 0 {
		policy.BatchLimit = opts.BatchLimit
	}
	if opts.Now == nil {
		opts.Now = now
	}
	r := retentionRun{cfg: cfg, policy: policy, StorageRetentionReport: StorageRetentionReport{
		DryRun: opts.DryRun, EvaluatedAt: opts.Now().UTC(), DraftTTLDays: policy.DraftTTLDays, DetailAndFileTTLDays: policy.DetailAndFileTTLDays,
	}}
	db = db.WithContext(ctx)
	if ok, err := retentionInstalled(db); err != nil {
		return r.StorageRetentionReport, err
	} else if !ok {
		return r.StorageRetentionReport, errors.New("STORAGE_RETENTION_MIGRATION_REQUIRED")
	}
	if err := checkHASchema(db); err != nil {
		return r.StorageRetentionReport, err
	}
	tables, err := db.Migrator().GetTables()
	if err != nil {
		return r.StorageRetentionReport, err
	}
	r.schedules = slices.Contains(tables, "review_schedules")
	r.notifications = slices.Contains(tables, "task_notifications")
	err = r.run(db)
	return r.StorageRetentionReport, err
}

func (r *retentionRun) run(db *gorm.DB) error {
	limit := r.policy.BatchLimit
	var pending []FileRetentionRecord
	if err := db.Where("retention_state = ?", FileRetentionPurgePendingFile).Order("file_id").Limit(limit).Find(&pending).Error; err != nil {
		return err
	}
	for _, f := range pending {
		if r.DryRun {
			r.EligibleFiles++
			shared, err := sharedStorageKey(db, f)
			if err != nil {
				return err
			}
			if shared {
				r.SkippedSharedStorageKeyCount++
			}
		} else {
			r.RetriedPendingFiles++
			if err := r.purge(db, f.FileID); err != nil {
				return err
			}
		}
	}
	// Keyset pagination avoids loading large payloads or letting a protected
	// first page permanently starve older, eligible tasks in subsequent runs.
	var last int64
	for r.EligibleDrafts+r.EligibleDetailPrunes < limit {
		var ids []int64
		if err := db.Model(&serviceTaskWorkspace{}).Where("sequence_id > ?", last).
			Where("NOT EXISTS (SELECT 1 FROM workspace_retention_records wr WHERE wr.task_key = service_task_workspaces.task_key AND wr.retention_state <> ?)", WorkspaceRetentionActive).
			Order("sequence_id").Limit(limit).Pluck("sequence_id", &ids).Error; err != nil {
			return err
		}
		if len(ids) == 0 {
			break
		}
		for _, id := range ids {
			last = id
			next := *r
			var files []FileRetentionRecord
			err := coreTransaction(db, func(tx *gorm.DB) error {
				var row serviceTaskWorkspace
				res := r.query(tx).Omit("Payload", "Summary").Where("sequence_id = ?", id).Find(&row)
				if res.Error != nil || res.RowsAffected == 0 {
					return res.Error
				}
				next.ScannedWorkspaces++
				var err error
				files, err = next.evaluate(tx, row)
				return err
			})
			if err != nil {
				return err
			}
			next.PrunedDrafts += next.EligibleDrafts - r.EligibleDrafts
			next.PrunedDetails += next.EligibleDetailPrunes - r.EligibleDetailPrunes
			if r.DryRun {
				next.PrunedDrafts, next.PrunedDetails = 0, 0
			}
			*r = next
			for _, f := range files {
				if err := r.purge(db, f.FileID); err != nil {
					return err
				}
			}
			if r.EligibleDrafts+r.EligibleDetailPrunes >= limit {
				break
			}
		}
		if len(ids) < limit {
			break
		}
	}
	return nil
}
