package core

import (
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
)

const combinedDailyPath = "/api/core/v1/anf-hco-daily/combined-reports"

var combinedDailyPatterns = []string{"POST " + combinedDailyPath, "GET " + combinedDailyPath, "GET " + combinedDailyPath + "/{report}", "PATCH " + combinedDailyPath + "/{report}/sources/{store}", "PATCH " + combinedDailyPath + "/{report}/draft"}
var combinedSubmission = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$`)
var combinedDailyStores = map[string]string{"ANF": anfToolkitBrand, "HCO": hcoToolkitBrand}

type dailySourceRef struct {
	Task       string `json:"task_id,omitempty"`
	Submission string `json:"submission_key,omitempty"`
}

func (s dailySourceRef) valid() bool {
	return (s.Task == "" && combinedSubmission.MatchString(s.Submission)) || (s.Submission == "" && dailyReportID.MatchString(s.Task))
}

type combinedDailySpec struct {
	Date       string                    `json:"report_date"`
	Comparison string                    `json:"comparison_date"`
	Sources    map[string]dailySourceRef `json:"sources"`
}
type combinedDailyRecord struct {
	combinedDailySpec
	Created      string `json:"created_at"`
	Draft        string `json:"draft_text"`
	DraftVersion int64  `json:"draft_revision"`
	DraftUpdated string `json:"draft_updated_at,omitempty"`
}
type combinedSource struct {
	dailySourceRef
	State   string `json:"state"`
	Archive string `json:"archive_status,omitempty"`
	Error   string `json:"error,omitempty"`
}
type dailyMetricsSource struct {
	Task       string          `json:"job_id"`
	Owner      string          `json:"owner_id"`
	Kind       string          `json:"kind"`
	Brand      string          `json:"brand"`
	Date       string          `json:"report_date"`
	Comparison string          `json:"comparison_date"`
	State      string          `json:"state"`
	Error      string          `json:"error"`
	Results    json.RawMessage `json:"results"`
}

func validDailyDate(v string) bool {
	d, e := time.Parse(time.DateOnly, v)
	return e == nil && d.Format(time.DateOnly) == v
}
func (a *App) registerCombinedDaily() {
	for _, pattern := range combinedDailyPatterns {
		a.Auth(pattern, a.combinedDaily)
	}
}
func combinedDailyGrant(tx *gorm.DB, p Principal, action string) error {
	if p.Kind != "employee" || p.EmployeeID == "" {
		return fail("PERMISSION_DENIED", 403)
	}
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		if e := authorize(tx, p, brand, "P1", anfHcoDailyWorkspaceApp, "view"); e != nil {
			return e
		}
		if action != "view" {
			if e := authorize(tx, p, brand, "P1", anfHcoDailyWorkspaceApp, action); e != nil {
				return e
			}
		}
	}
	return nil
}
func combinedDailyPage(q url.Values) (int, int, string, string, error) {
	page, size := 1, 20
	var start, end string
	for k, v := range q {
		if len(v) != 1 {
			return 0, 0, "", "", fail("VALIDATION_ERROR", 422)
		}
		switch k {
		case "page", "page_size":
			n, e := strconv.Atoi(v[0])
			if e != nil || !dailyPage.MatchString(v[0]) || n > 1000000 || (k == "page_size" && n > 100) {
				return 0, 0, "", "", fail("VALIDATION_ERROR", 422)
			}
			if k == "page" {
				page = n
			} else {
				size = n
			}
		case "start_date", "end_date":
			if !validDailyDate(v[0]) {
				return 0, 0, "", "", fail("VALIDATION_ERROR", 422)
			}
			if k == "start_date" {
				start = v[0]
			} else {
				end = v[0]
			}
		default:
			return 0, 0, "", "", fail("VALIDATION_ERROR", 422)
		}
	}
	if start != "" && end != "" && start > end {
		return 0, 0, "", "", fail("VALIDATION_ERROR", 422)
	}
	return page, size, start, end, nil
}
func (a *App) combinedDailySource(tx *gorm.DB, employee, code string, ref dailySourceRef, spec combinedDailySpec) (combinedSource, map[string]any, *bool, error) {
	src := combinedSource{dailySourceRef: ref, State: "MISSING"}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P1", app: anfHcoDailyWorkspaceApp, brand: combinedDailyStores[code]}
	q := tx.Where("employee_id = ?", employee)
	if ref.Task != "" {
		q = q.Where("task_key = ?", scope.key("task", ref.Task))
	} else {
		q = q.Where("owner_key = ?", scope.key("request", employee, ref.Submission))
	}
	var row serviceTaskWorkspace
	err := q.Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return src, nil, nil, nil
	}
	if err != nil {
		return src, nil, nil, err
	}
	var source struct {
		Run   dailyMetricsSource
		Files map[string]json.RawMessage
	}
	if json.Unmarshal([]byte(row.Payload), &source) != nil {
		return src, nil, nil, fail("DAILY_SOURCE_INTEGRITY_ERROR", 503)
	}
	run := source.Run
	if run.Kind != "" {
		src.State = "MISMATCH"
		return src, nil, nil, nil
	}
	if run.Task != row.TaskID || run.Owner != employee || run.Brand != code || row.TaskKey != scope.key("task", row.TaskID) {
		return src, nil, nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	src.Task, src.Submission, src.State, src.Error = row.TaskID, row.IdempotencyKey, run.State, run.Error
	if run.Date != spec.Date || (run.Comparison != "" && run.Comparison != spec.Comparison) {
		src.State = "MISMATCH"
		return src, nil, nil, nil
	}
	if src.State != "COMPLETED" && src.State != "PARTIAL" {
		return src, nil, nil, nil
	}
	var metrics struct {
		Current *struct {
			Include *bool `json:"include_rprl"`
		}
	}
	if json.Unmarshal(run.Results, &metrics) != nil || metrics.Current == nil || run.Comparison == "" {
		return src, nil, nil, fail("DAILY_SOURCE_INTEGRITY_ERROR", 503)
	}
	// DailyMetrics predating the include_rprl field used the original true default.
	if metrics.Current.Include == nil {
		defaultInclude := true
		metrics.Current.Include = &defaultInclude
	}
	src.Archive = "PENDING"
	if _, ok := source.Files["report-text"]; ok {
		src.Archive = "ARCHIVED"
	}
	return src, map[string]any{"task_id": row.TaskID, "brand": code, "report_date": run.Date, "comparison_date": run.Comparison, "results": run.Results, "state": run.State}, metrics.Current.Include, nil
}

func (a *App) combinedDailyView(tx *gorm.DB, employee string, row serviceTaskWorkspace, d combinedDailyRecord, detail bool) (map[string]any, map[string]combinedSource, error) {
	sources := map[string]combinedSource{}
	reports := map[string]map[string]any{}
	ids := map[string]string{}
	states := map[string]bool{}
	var include *bool
	for _, code := range []string{"ANF", "HCO"} {
		src, report, rule, e := a.combinedDailySource(tx, employee, code, d.Sources[code], d.combinedDailySpec)
		if e != nil {
			return nil, nil, e
		}
		sources[code] = src
		states[src.State] = true
		if src.Task != "" && src.State != "MISSING" && src.State != "MISMATCH" {
			ids[code] = src.Task
		}
		if report != nil {
			reports[code] = report
		}
		if rule != nil {
			if include != nil && *include != *rule {
				states["MISMATCH"] = true
			}
			include = rule
		}
	}
	state := "PENDING"
	switch {
	case states["MISMATCH"]:
		state = "SOURCE_MISMATCH"
	case states["FAILED"]:
		state = "FAILED"
	case len(reports) == 2 && states["PARTIAL"]:
		state = "PARTIAL"
	case len(reports) == 2:
		state = "COMPLETED"
	}
	doc := map[string]any{"report_id": row.TaskID, "revision": row.Revision, "brands": []string{"ANF", "HCO"}, "sources": sources, "source_task_ids": ids,
		"report_date": d.Date, "comparison_date": d.Comparison, "created_at": d.Created, "state": state, "draft_revision": d.DraftVersion, "has_manual_draft": d.DraftVersion > 0}
	if detail {
		doc["draft_text"] = d.Draft
		doc["draft_updated_at"] = d.DraftUpdated
		if state == "COMPLETED" || state == "PARTIAL" {
			doc["source_reports"] = reports
		}
	}
	return doc, sources, nil
}

func dailyPairID(scope workspaceScope, employee string, sources map[string]dailySourceRef) string {
	return scope.key("pair", employee, sources["ANF"].Submission, sources["HCO"].Submission)[:32]
}

// Task IDs supplied from history and submission keys supplied by a new page denote
// the same original job. Only Core can resolve a historical ID to its employee-owned key.
func (a *App) dailyCanonicalRef(tx *gorm.DB, employee, code string, ref dailySourceRef, spec combinedDailySpec) (dailySourceRef, error) {
	src, _, _, err := a.combinedDailySource(tx, employee, code, ref, spec)
	if err != nil {
		return dailySourceRef{}, err
	}
	if src.State == "MISSING" && ref.Task != "" {
		return dailySourceRef{}, fail("RESOURCE_NOT_FOUND", 404)
	}
	if src.State == "MISMATCH" {
		return dailySourceRef{}, fail("DAILY_SOURCE_MISMATCH", 409)
	}
	return dailySourceRef{Submission: src.Submission}, nil
}

func (a *App) combinedDaily(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	write := r.Method != http.MethodGet
	action := "view"
	if write {
		action = "execute"
	}
	if e := combinedDailyGrant(tx, p, action); e != nil {
		return nil, e
	}
	if a.Config.SharedWorkload == nil {
		return nil, fail("TASK_WORKSPACE_UNAVAILABLE", 503)
	}
	if write {
		media, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if e != nil || media != "application/json" {
			return nil, fail("UNSUPPORTED_MEDIA_TYPE", 415)
		}
		limit := int64(4096)
		if r.Method == http.MethodPatch && r.PathValue("store") == "" {
			limit = 7 << 20
		}
		if r.ContentLength > limit {
			return nil, fail("FILE_SIZE_LIMIT", 413)
		}
		r.Body = http.MaxBytesReader(nil, r.Body, limit)
	}
	scope := workspaceScope{service: "employee-anf-hco-combined-daily", module: "P1", app: anfHcoDailyWorkspaceApp}
	employee, id := p.EmployeeID, r.PathValue("report")
	if r.Method == http.MethodGet && id == "" {
		return a.listCombinedDaily(tx, r, scope, employee)
	}
	if r.URL.RawQuery != "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if r.Method == http.MethodPost || r.PathValue("store") != "" {
		// Serialize initial-pair and current-pair aliases within this employee.
		// A repair and a concurrent history import must resolve to one report.
		var employeeRow Employee
		if err := lock(tx).Select("id").Take(&employeeRow, "id = ?", employee).Error; err != nil {
			return nil, err
		}
	}
	if r.Method == http.MethodPost {
		return a.createCombinedDaily(tx, r, scope, p)
	}
	if !dailyReportID.MatchString(id) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	query := tx
	if write {
		query = lock(tx)
	}
	var row serviceTaskWorkspace
	if e := authorizationLookup(query.Take(&row, "task_key = ? AND employee_id = ?", scope.key("record", employee, id), employee).Error, "RESOURCE_NOT_FOUND", 404); e != nil {
		return nil, e
	}
	var data combinedDailyRecord
	if json.Unmarshal([]byte(row.Payload), &data) != nil {
		return nil, fail("DAILY_SOURCE_INTEGRITY_ERROR", 503)
	}
	doc, sources, e := a.combinedDailyView(tx, employee, row, data, true)
	if e != nil {
		return nil, e
	}
	if !write {
		return doc, nil
	}
	event := "p1.combined.draft"
	if store := r.PathValue("store"); store != "" {
		changed, err := a.replaceCombinedSource(tx, r, scope, employee, store, &row, &data, doc, sources)
		if err != nil {
			return nil, err
		}
		if !changed {
			return doc, nil
		}
		event = "p1.combined.source"
	} else if err := editCombinedDraft(r, doc, &data); err != nil {
		return nil, err
	}
	dataJSON, _ := json.Marshal(data)
	updated := tx.Model(&serviceTaskWorkspace{}).Where("task_key = ? AND revision = ?", row.TaskKey, row.Revision).Updates(map[string]any{"revision": gorm.Expr("revision + 1"), "payload": string(dataJSON), "owner_key": row.OwnerKey})
	if updated.Error != nil {
		return nil, updated.Error
	}
	if updated.RowsAffected != 1 {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	row.Revision++
	if err := auditCombinedDaily(tx, p, event, row); err != nil {
		return nil, err
	}
	doc, _, e = a.combinedDailyView(tx, employee, row, data, true)
	return doc, e
}

func (a *App) listCombinedDaily(tx *gorm.DB, r *http.Request, scope workspaceScope, employee string) (any, error) {
	q, e := url.ParseQuery(r.URL.RawQuery)
	if e != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	page, size, start, end, e := combinedDailyPage(q)
	if e != nil {
		return nil, e
	}
	items := []map[string]any{}
	var total int64
	query := tx.Model(&serviceTaskWorkspace{}).Where("employee_scope = ? AND employee_id = ?", scope.key("employee", employee), employee)
	if start != "" {
		query = query.Where("idempotency_key >= ?", start)
	}
	if end != "" {
		query = query.Where("idempotency_key <= ?", end)
	}
	if e = query.Count(&total).Error; e != nil {
		return nil, e
	}
	var rows []serviceTaskWorkspace
	if e = query.Order("sequence_id DESC").Offset((page - 1) * size).Limit(size).Find(&rows).Error; e != nil {
		return nil, e
	}
	for _, row := range rows {
		var d combinedDailyRecord
		if json.Unmarshal([]byte(row.Payload), &d) != nil {
			return nil, fail("DAILY_SOURCE_INTEGRITY_ERROR", 503)
		}
		v, _, e := a.combinedDailyView(tx, employee, row, d, false)
		if e != nil {
			return nil, e
		}
		items = append(items, v)
	}
	return map[string]any{"items": items, "page": page, "page_size": size, "total": total}, nil
}

func auditCombinedDaily(tx *gorm.DB, p Principal, action string, row serviceTaskWorkspace) error {
	// One cross-brand report, independent of the two stores' completion events.
	return audit(tx, p, action, "", anfHcoDailyWorkspaceApp, "success", map[string]any{
		"resource_id": row.TaskID, "revision": row.Revision, "brands": []string{anfToolkitBrand, hcoToolkitBrand},
	})
}

func (a *App) createCombinedDaily(tx *gorm.DB, r *http.Request, scope workspaceScope, p Principal) (any, error) {
	employee := p.EmployeeID
	var in combinedDailySpec
	if e := decode(r, &in); e != nil {
		return nil, e
	}
	if !validDailyDate(in.Date) || !validDailyDate(in.Comparison) || len(in.Sources) != 2 || !in.Sources["ANF"].valid() || !in.Sources["HCO"].valid() {
		return nil, fail("INVALID_DAILY_COMBINATION", 422)
	}
	for _, code := range []string{"ANF", "HCO"} {
		if in.Sources[code].Task == "" {
			continue
		}
		ref, err := a.dailyCanonicalRef(tx, employee, code, in.Sources[code], in)
		if err != nil {
			return nil, err
		}
		in.Sources[code] = ref
	}
	id := dailyPairID(scope, employee, in.Sources)
	key := scope.key("record", employee, id)
	var row serviceTaskWorkspace
	err := tx.Take(&row, "task_key = ? OR owner_key = ?", key, key).Error
	var record combinedDailyRecord
	if errors.Is(err, gorm.ErrRecordNotFound) {
		for _, code := range []string{"ANF", "HCO"} {
			if _, e := a.dailyCanonicalRef(tx, employee, code, in.Sources[code], in); e != nil {
				return nil, e
			}
		}
		record = combinedDailyRecord{combinedDailySpec: in, Created: now().UTC().Format(time.RFC3339Nano)}
		raw, _ := json.Marshal(in)
		payload, _ := json.Marshal(record)
		row = serviceTaskWorkspace{TaskKey: key, OwnerKey: key, EmployeeScope: scope.key("employee", employee), CreationNonce: newID(), TaskID: id, EmployeeID: employee, IdempotencyKey: in.Date, RequestSHA256: textHash(string(raw)), Revision: 1, Payload: workspaceJSON(payload), Summary: "{}"}
		if err = tx.Create(&row).Error; err != nil {
			return nil, err
		}
		if err = auditCombinedDaily(tx, p, "p1.combined.create", row); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	} else {
		if err = json.Unmarshal([]byte(row.Payload), &record); err != nil {
			return nil, err
		}
		if record.Date != in.Date || record.Comparison != in.Comparison {
			return nil, fail("DAILY_COMBINATION_CONFLICT", 409)
		}
	}
	doc, _, e := a.combinedDailyView(tx, employee, row, record, true)
	if e != nil {
		return nil, e
	}
	return doc, nil
}

func (a *App) replaceCombinedSource(tx *gorm.DB, r *http.Request, scope workspaceScope, employee, store string, row *serviceTaskWorkspace, data *combinedDailyRecord, doc map[string]any, sources map[string]combinedSource) (bool, error) {
	if _, ok := combinedDailyStores[store]; !ok {
		return false, fail("RESOURCE_NOT_FOUND", 404)
	}
	var change struct {
		Expected *int64         `json:"expected_revision"`
		Source   dailySourceRef `json:"source"`
	}
	if e := decode(r, &change); e != nil {
		return false, e
	}
	if change.Expected == nil || *change.Expected < 1 || !change.Source.valid() {
		return false, fail("INVALID_DAILY_COMBINATION", 422)
	}
	if *change.Expected != row.Revision {
		return false, fail("REVISION_CONFLICT", 409)
	}
	newRef, err := a.dailyCanonicalRef(tx, employee, store, change.Source, data.combinedDailySpec)
	if err != nil {
		return false, err
	}
	if newRef == data.Sources[store] {
		return false, nil
	}
	touched := sources[store].State
	ready := func(state string) bool { return state == "PARTIAL" || state == "COMPLETED" }
	differentPolicies := doc["state"] == "SOURCE_MISMATCH" && ready(sources["ANF"].State) && ready(sources["HCO"].State)
	if touched != "MISSING" && touched != "FAILED" && touched != "MISMATCH" && !differentPolicies {
		return false, fail("DAILY_SOURCE_ALREADY_BOUND", 409)
	}
	data.Sources[store] = newRef
	currentKey := scope.key("record", employee, dailyPairID(scope, employee, data.Sources))
	var existing int64
	if e := tx.Model(&serviceTaskWorkspace{}).Where("task_key <> ? AND (task_key = ? OR owner_key = ?)", row.TaskKey, currentKey, currentKey).Count(&existing).Error; e != nil {
		return false, e
	}
	if existing > 0 {
		return false, fail("DAILY_COMBINATION_CONFLICT", 409)
	}
	row.OwnerKey = currentKey
	return true, nil
}

func editCombinedDraft(r *http.Request, doc map[string]any, data *combinedDailyRecord) error {
	var change struct {
		Expected *int64  `json:"expected_revision"`
		Text     *string `json:"text"`
	}
	if e := decode(r, &change); e != nil {
		return e
	}
	if change.Expected == nil || *change.Expected < 0 || change.Text == nil || !utf8.ValidString(*change.Text) || len(*change.Text) > 1<<20 {
		return fail("INVALID_DAILY_DRAFT", 422)
	}
	if doc["state"] != "COMPLETED" && doc["state"] != "PARTIAL" {
		return fail("DAILY_COMBINATION_NOT_READY", 409)
	}
	if *change.Expected != data.DraftVersion {
		return fail("REVISION_CONFLICT", 409)
	}
	data.Draft = *change.Text
	data.DraftVersion++
	data.DraftUpdated = now().UTC().Format(time.RFC3339Nano)
	return nil
}
