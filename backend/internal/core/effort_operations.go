package core

import (
	"cmp"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

type effortOperation struct {
	OperationID   string `json:"operation_id"`
	OperationName string `json:"operation_name"`
	BrandID       string `json:"brand_id"`
	ModuleID      string `json:"module_id"`
	Count         int64  `json:"sample_count"`
	Baseline      int64  `json:"manual_baseline_ms"`
	Intervention  int64  `json:"human_intervention_ms"`
	Machine       *int64 `json:"machine_total_ms"`
}
type publicEffortSample struct {
	TaskRef         string `json:"task_ref"`
	BaselineVersion string `json:"baseline_version"`
	ExecutionRef    string `json:"execution_ref"`
	ResultRef       string `json:"result_ref"`
	Machine         *int64 `json:"machine_ms"`
}
type effortSampleDetail struct {
	publicEffortSample
	Date         string `json:"measurement_date"`
	Baseline     int64  `json:"manual_baseline_ms"`
	Intervention int64  `json:"human_intervention_ms"`
}
type effortSamplePage struct {
	Operation string               `json:"-"`
	Cursor    string               `json:"-"`
	Items     []effortSampleDetail `json:"items"`
	Next      string               `json:"next_cursor"`
	State     string               `json:"state"`
}
type publicEffortProjection struct {
	OperationID string `json:"operation_id"`
	Name        string `json:"operation_name"`
	publicEffortSample
}

func (p *publicEffortProjection) valid() bool {
	for _, id := range []string{p.OperationID, p.TaskRef, p.BaselineVersion, p.ExecutionRef, p.ResultRef} {
		if !validID(id) {
			return false
		}
	}
	return strings.TrimSpace(p.Name) != "" && utf8.RuneCountInString(p.Name) <= 100 && strings.IndexFunc(p.Name, unicode.IsControl) < 0 && (p.Machine == nil || (*p.Machine >= 0 && *p.Machine <= maxTimingMilliseconds))
}

type operationKey struct{ brand, module, id string }

func collectEffortOperation(groups map[operationKey]*effortOperation, raw []byte, publicOccurrences int64, brand, module string, date time.Time, manual, actual int64, page *effortSamplePage) error {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var p publicEffortProjection
	if publicOccurrences != 1 || json.Unmarshal(raw, &p) != nil || !p.valid() {
		return errors.New("invalid public effort projection")
	}
	key := operationKey{brand, module, p.OperationID}
	group := groups[key]
	if group == nil {
		zero := int64(0)
		group = &effortOperation{BrandID: brand, ModuleID: module, OperationID: p.OperationID, OperationName: p.Name, Machine: &zero}
		groups[key] = group
	}
	if group.OperationName != p.Name {
		return errors.New("conflicting public operation names")
	}
	group.Count++
	group.Baseline += manual
	group.Intervention += actual
	if group.Machine != nil {
		if p.Machine == nil || *p.Machine > maxTimingMilliseconds-*group.Machine {
			group.Machine = nil
		} else {
			*group.Machine += *p.Machine
		}
	}
	if page != nil && p.OperationID == page.Operation && p.TaskRef > page.Cursor {
		if len(page.Items) < 50 {
			page.Items = append(page.Items, effortSampleDetail{p.publicEffortSample, date.Format(time.DateOnly), manual, actual})
		} else {
			page.Next = page.Items[49].TaskRef
		}
	}
	return nil
}
func compareEffortOperations(a, b effortOperation) int {
	return cmp.Or(cmp.Compare(a.BrandID, b.BrandID), cmp.Compare(a.ModuleID, b.ModuleID), cmp.Compare(a.OperationID, b.OperationID))
}
func (a *App) effortOperationSamples(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	invalid := fail("VALIDATION_ERROR", 422)
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, invalid
	}
	for k, v := range q {
		if len(v) != 1 || v[0] == "" {
			return nil, invalid
		}
		switch k {
		case "brand_id", "operation_id", "cursor":
			if !validID(v[0]) {
				return nil, invalid
			}
		case "module_id":
			if !checkModule(v[0]) {
				return nil, invalid
			}
		case "from", "to":
		default:
			return nil, invalid
		}
	}
	to, err := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if err != nil || q.Get("operation_id") == "" || q.Get("module_id") == "" || q.Get("brand_id") == "" {
		return nil, invalid
	}
	var from *time.Time
	if q.Has("from") {
		start, err := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
		if err != nil || start.After(to) {
			return nil, invalid
		}
		from = &start
	}
	page := effortSamplePage{Operation: q.Get("operation_id"), Cursor: q.Get("cursor"), Items: []effortSampleDetail{}}
	data := a.readHumanEffort(db, from, to, q.Get("brand_id"), q.Get("module_id"), &page)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	if data.State == "UNAVAILABLE" {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	page.State = data.State
	if page.State == "AVAILABLE" && len(data.Operations) == 0 {
		page.State = "NOT_CONNECTED"
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: page}, nil
}
