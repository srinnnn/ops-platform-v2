package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
)

type SyntheticWarehouse struct {
	mu                 sync.Mutex
	rows               map[string][]map[string]any
	data               map[string]DataBatch
	writes             map[string]string
	TimeoutAfterCommit bool
}

func NewSyntheticWarehouse() *SyntheticWarehouse {
	return &SyntheticWarehouse{rows: map[string][]map[string]any{}, data: map[string]DataBatch{}, writes: map[string]string{}}
}
func (s *SyntheticWarehouse) Synthetic() bool { return true }
func (s *SyntheticWarehouse) initialize() {
	if s.rows == nil {
		s.rows = map[string][]map[string]any{}
	}
	if s.data == nil {
		s.data = map[string]DataBatch{}
	}
	if s.writes == nil {
		s.writes = map[string]string{}
	}
}
func cloneRows(rows []map[string]any) []map[string]any {
	b, _ := json.Marshal(rows)
	var out []map[string]any
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	_ = d.Decode(&out)
	return out
}
func (s *SyntheticWarehouse) RegisterData(ref, brand, dataset, task string, rows []map[string]any) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.initialize()
	copied := cloneRows(rows)
	sha := digest(copied)
	s.data[ref] = DataBatch{BrandID: brand, DatasetID: dataset, TaskID: task, SHA256: sha, Rows: copied}
	return sha
}
func (s *SyntheticWarehouse) Resolve(ref string) (DataBatch, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.initialize()
	d, ok := s.data[ref]
	if !ok {
		return d, fail("RESOURCE_NOT_FOUND", 404)
	}
	d.Rows = cloneRows(d.Rows)
	return d, nil
}
func (s *SyntheticWarehouse) Query(dataset, brand, field string) ([]map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.initialize()
	out := []map[string]any{}
	for _, r := range s.rows[dataset] {
		if r[field] == brand {
			out = append(out, r)
		}
	}
	return cloneRows(out), nil
}
func (s *SyntheticWarehouse) Write(operation, dataset, brand, batch string, rows []map[string]any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.initialize()
	if _, ok := s.writes[operation]; !ok {
		s.rows[dataset] = append(s.rows[dataset], cloneRows(rows)...)
		s.writes[operation] = newID()
	}
	if s.TimeoutAfterCommit {
		return errors.New("SYNTHETIC_RESULT_UNKNOWN")
	}
	return nil
}
func (s *SyntheticWarehouse) Readback(operation string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.initialize()
	return s.writes[operation], nil
}

func (a *App) warehouseAdapter() (WarehouseAdapter, error) {
	if a.Warehouse == nil || (a.Warehouse.Synthetic() && (a.Config.Mode == "production" || !a.Config.EnableLocal)) {
		return nil, fail("WAREHOUSE_ADAPTER_UNAVAILABLE", 503)
	}
	return a.Warehouse, nil
}
func warehouseGrant(tx *gorm.DB, p Principal, dataset string, write bool) error {
	if p.Kind == "service" {
		scope := "read"
		if write {
			scope = "write"
		}
		if !p.Scopes["warehouse."+dataset+"."+scope] {
			return fail("PERMISSION_DENIED", 403)
		}
		return nil
	}
	if p.Kind != "employee" {
		return fail("PERMISSION_DENIED", 403)
	}
	var e Employee
	if err := authorizationLookup(tx.First(&e, "id = ?", p.EmployeeID).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if e.Status != "ACTIVE" {
		return fail("PERMISSION_DENIED", 403)
	}
	if e.Superadmin {
		return nil
	}
	var g DatasetGrant
	if err := authorizationLookup(tx.First(&g, "employee_id = ? AND dataset_id = ?", e.ID, dataset).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if (write && !g.CanWrite) || (!write && !g.CanRead) {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}

var decimalPattern = regexp.MustCompile(`^-?[0-9]+(?:\.[0-9]+)?$`)

func warehouseValue(value any, spec FieldSpec) bool {
	if value == nil {
		return spec.Nullable
	}
	switch spec.Type {
	case "string":
		s, ok := value.(string)
		return ok && len(s) <= 10000
	case "boolean":
		_, ok := value.(bool)
		return ok
	case "integer":
		switch v := value.(type) {
		case float64:
			return !math.IsNaN(v) && !math.IsInf(v, 0) && math.Trunc(v) == v && math.Abs(v) <= 9007199254740991
		case int:
			return int64(v) >= -9007199254740991 && int64(v) <= 9007199254740991
		case int64:
			return v >= -9007199254740991 && v <= 9007199254740991
		case json.Number:
			i, e := v.Int64()
			return e == nil && i >= -9007199254740991 && i <= 9007199254740991
		}
	case "decimal":
		s, ok := value.(string)
		return ok && len(s) <= 100 && decimalPattern.MatchString(s)
	}
	return false
}
func warehouseRows(d Dataset, brand string, rows []map[string]any) error {
	for _, row := range rows {
		if len(row) != len(d.Fields) || row[d.BrandField] != brand {
			return fail("DATASET_INTEGRITY_ERROR", 422)
		}
		for k, spec := range d.Fields {
			v, exists := row[k]
			if !exists || !warehouseValue(v, spec) {
				return fail("VALIDATION_ERROR", 422)
			}
		}
	}
	return nil
}

type warehouseFilter struct {
	Field    string `json:"field"`
	Operator string `json:"operator"`
	Value    any    `json:"value"`
}
type warehouseQuery struct {
	BrandID       string            `json:"brand_id"`
	ModuleID      string            `json:"module_id"`
	ApplicationID string            `json:"application_id"`
	DatasetID     string            `json:"dataset_id"`
	SchemaVersion string            `json:"schema_version"`
	Filters       []warehouseFilter `json:"filters"`
	Cursor        *string           `json:"cursor"`
	Limit         int               `json:"limit"`
}
type warehouseWrite struct {
	BrandID       string `json:"brand_id"`
	ModuleID      string `json:"module_id"`
	ApplicationID string `json:"application_id"`
	DatasetID     string `json:"dataset_id"`
	SchemaVersion string `json:"schema_version"`
	BatchID       string `json:"batch_id"`
	TaskID        string `json:"task_id"`
	DataRef       string `json:"validated_data_ref"`
	SHA256        string `json:"sha256"`
}

func warehouseDataset(tx *gorm.DB, id, version string) (Dataset, error) {
	var d Dataset
	if err := authorizationLookup(tx.First(&d, "id = ?", id).Error, "DATASET_SCHEMA_UNSUPPORTED", 422); err != nil {
		return d, err
	}
	if d.SchemaVersion != version {
		return d, fail("DATASET_SCHEMA_UNSUPPORTED", 422)
	}
	return d, nil
}
func warehouseView(op WarehouseOperation) map[string]any {
	return map[string]any{"operation_id": op.ID, "batch_id": op.BatchID, "state": op.State, "readback_ref": nullable(op.ReadbackRef), "error_code": nullable(op.ErrorCode)}
}

// Persist only an unresolved outcome. A concurrent confirmation owns both
// the durable reference and its audit event.
func persistWarehouseOutcome(tx *gorm.DB, op *WarehouseOperation, state, ref, code string) (bool, error) {
	result := tx.Model(&WarehouseOperation{}).
		Where("id = ? AND state IN ?", op.ID, []string{"ACCEPTED", "UNKNOWN"}).
		Updates(map[string]any{"state": state, "readback_ref": ref, "error_code": code})
	if result.Error != nil {
		return false, result.Error
	}
	if result.RowsAffected == 0 {
		return false, lock(tx).First(op, "id = ?", op.ID).Error
	}
	op.State, op.ReadbackRef, op.ErrorCode = state, ref, code
	return true, nil
}

func (a *App) registerWarehouse() {
	a.Auth("POST /api/core/v1/warehouse/datasets", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var d Dataset
		if e := decode(r, &d); e != nil {
			return nil, e
		}
		if !validID(d.ID) || !validID(d.SchemaVersion) || len(d.Fields) < 1 || len(d.Fields) > 100 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		brand, ok := d.Fields[d.BrandField]
		if !ok || brand.Type != "string" || brand.Nullable {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		for k, s := range d.Fields {
			if !validID(k) || !contains([]string{"string", "integer", "decimal", "boolean"}, s.Type) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		}
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "dataset.register", d, func() (any, error) {
			if err := tx.Create(&d).Error; err != nil {
				if errors.Is(err, gorm.ErrDuplicatedKey) {
					return nil, fail("DATASET_ALREADY_REGISTERED", 409)
				}
				return nil, err
			}
			if e := audit(tx, p, "warehouse.dataset.register", "", "", "success", map[string]any{"dataset_id": d.ID}); e != nil {
				return nil, e
			}
			return d, nil
		})
	})
	a.Auth("POST /api/core/v1/warehouse/datasets/{dataset_id}/grants", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b struct {
			EmployeeID string `json:"employee_id"`
			CanRead    bool   `json:"can_read"`
			CanWrite   bool   `json:"can_write"`
		}
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		var d Dataset
		var emp Employee
		if err := authorizationLookup(tx.First(&d, "id = ?", r.PathValue("dataset_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if err := authorizationLookup(tx.First(&emp, "id = ?", b.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "dataset.grant:"+d.ID+":"+emp.ID, b, func() (any, error) {
			g := DatasetGrant{EmployeeID: emp.ID, DatasetID: d.ID, CanRead: b.CanRead, CanWrite: b.CanWrite}
			if e := tx.Save(&g).Error; e != nil {
				return nil, e
			}
			if e := audit(tx, p, "warehouse.dataset.grant", "", "", "success", map[string]any{"dataset_id": d.ID, "employee_id": emp.ID}); e != nil {
				return nil, e
			}
			return g, nil
		})
	})
	a.Auth("POST /api/core/v1/warehouse/queries", a.queryWarehouse)
	a.Mux.HandleFunc("POST /api/core/v1/warehouse/write-requests", a.writeWarehouse)
	a.Auth("GET /api/core/v1/warehouse/write-requests/{operation_id}", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var op WarehouseOperation
		if err := authorizationLookup(tx.First(&op, "id = ?", r.PathValue("operation_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if op.BrandID != r.URL.Query().Get("brand_id") {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		if e := authorize(tx, p, op.BrandID, op.ModuleID, op.ApplicationID, "view"); e != nil {
			return nil, e
		}
		if e := warehouseGrant(tx, p, op.DatasetID, false); e != nil {
			return nil, e
		}
		if op.State == "UNKNOWN" || op.State == "ACCEPTED" {
			adapter, e := a.warehouseAdapter()
			if e != nil {
				return nil, e
			}
			ref, e := adapter.Readback(op.ID)
			if e != nil {
				return nil, unknown("OUTCOME_UNKNOWN")
			}
			if ref != "" {
				changed, err := persistWarehouseOutcome(tx, &op, "COMMITTED", ref, "")
				if err != nil {
					return nil, err
				}
				if changed {
					if err = audit(tx, p, "warehouse.write.readback", op.BrandID, op.ApplicationID, "success", map[string]any{"operation_id": op.ID}); err != nil {
						return nil, err
					}
				}
			}
		}
		return warehouseView(op), nil
	})
}
func warehouseCompare(actual, expected any, spec FieldSpec, op string) bool {
	if op == "eq" {
		if spec.Type == "decimal" && actual != nil && expected != nil {
			av, aok := new(big.Rat).SetString(actual.(string))
			bv, bok := new(big.Rat).SetString(expected.(string))
			return aok && bok && av.Cmp(bv) == 0
		}
		return digest(actual) == digest(expected)
	}
	if op == "in" {
		xs, ok := expected.([]any)
		if !ok {
			return false
		}
		for _, v := range xs {
			if warehouseCompare(actual, v, spec, "eq") {
				return true
			}
		}
		return false
	}
	if actual == nil || expected == nil {
		return false
	}
	cmp := 0
	switch spec.Type {
	case "decimal":
		av, _ := new(big.Rat).SetString(actual.(string))
		bv, _ := new(big.Rat).SetString(expected.(string))
		cmp = av.Cmp(bv)
	case "integer":
		av, _ := new(big.Rat).SetString(string(mustJSON(actual)))
		bv, _ := new(big.Rat).SetString(string(mustJSON(expected)))
		if av == nil || bv == nil {
			return false
		}
		cmp = av.Cmp(bv)
	case "string":
		cmp = strings.Compare(actual.(string), expected.(string))
	default:
		return false
	}
	return (op == "gte" && cmp >= 0) || (op == "lte" && cmp <= 0)
}
func (a *App) queryWarehouse(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b warehouseQuery
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	if b.Limit < 1 || b.Limit > 100 || len(b.Filters) > 20 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if e := authorize(tx, p, b.BrandID, b.ModuleID, b.ApplicationID, "view"); e != nil {
		return nil, e
	}
	if e := warehouseGrant(tx, p, b.DatasetID, false); e != nil {
		return nil, e
	}
	d, e := warehouseDataset(tx, b.DatasetID, b.SchemaVersion)
	if e != nil {
		return nil, e
	}
	for _, f := range b.Filters {
		spec, ok := d.Fields[f.Field]
		if !ok || !contains([]string{"eq", "gte", "lte", "in"}, f.Operator) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if f.Operator == "in" {
			xs, ok := f.Value.([]any)
			if !ok || len(xs) < 1 || len(xs) > 100 {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			for _, v := range xs {
				if !warehouseValue(v, spec) {
					return nil, fail("VALIDATION_ERROR", 422)
				}
			}
		} else if !warehouseValue(f.Value, spec) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	signature := digest([]any{p.Subject, b.BrandID, b.ModuleID, b.ApplicationID, b.DatasetID, b.SchemaVersion, b.Filters})[:32]
	offset := 0
	if b.Cursor != nil {
		parts := strings.Split(*b.Cursor, ".")
		if len(parts) != 2 || parts[0] != signature {
			return nil, fail("INVALID_CURSOR", 422)
		}
		offset, e = strconv.Atoi(parts[1])
		if e != nil || offset < 0 {
			return nil, fail("INVALID_CURSOR", 422)
		}
	}
	adapter, e := a.warehouseAdapter()
	if e != nil {
		return nil, e
	}
	rows, e := adapter.Query(d.ID, b.BrandID, d.BrandField)
	if e != nil {
		return nil, e
	}
	if e = warehouseRows(d, b.BrandID, rows); e != nil {
		return nil, e
	}
	filtered := []map[string]any{}
	for _, row := range rows {
		matched := true
		for _, f := range b.Filters {
			if !warehouseCompare(row[f.Field], f.Value, d.Fields[f.Field], f.Operator) {
				matched = false
				break
			}
		}
		if matched {
			filtered = append(filtered, row)
		}
	}
	if offset > len(filtered) {
		offset = len(filtered)
	}
	end := offset + b.Limit
	var cursor any
	if end < len(filtered) {
		cursor = signature + "." + strconv.Itoa(end)
	} else {
		end = len(filtered)
	}
	if e = audit(tx, p, "warehouse.query", b.BrandID, b.ApplicationID, "success", map[string]any{"dataset_id": d.ID}); e != nil {
		return nil, e
	}
	return map[string]any{"dataset_id": d.ID, "schema_version": d.SchemaVersion, "rows": filtered[offset:end], "next_cursor": cursor}, nil
}
func (a *App) writeWarehouse(w http.ResponseWriter, r *http.Request) {
	p, e := a.Identity.Authenticate(a, r)
	if e != nil {
		a.error(w, e)
		return
	}
	var b warehouseWrite
	if e = decode(r, &b); e != nil {
		a.error(w, e)
		return
	}
	key := r.Header.Get("Idempotency-Key")
	if !validID(key) || !validID(b.BatchID) || !validID(b.TaskID) || !validID(b.DataRef) || len(b.SHA256) != 64 {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	adapter, e := a.warehouseAdapter()
	if e != nil {
		a.error(w, e)
		return
	}
	if !adapter.Synthetic() {
		a.error(w, fail("REAL_WAREHOUSE_CONTRACT_PENDING", 503))
		return
	}
	data, e := adapter.Resolve(b.DataRef)
	if e != nil {
		a.error(w, e)
		return
	}
	if data.BrandID != b.BrandID || data.DatasetID != b.DatasetID || data.TaskID != b.TaskID || data.SHA256 != b.SHA256 || digest(data.Rows) != b.SHA256 || len(data.Rows) < 1 || len(data.Rows) > 1000 {
		a.error(w, fail("DATA_REFERENCE_MISMATCH", 422))
		return
	}
	op := WarehouseOperation{}
	created := false
	kh := digest([]any{p.Kind, p.Subject, "warehouse.write", b.BrandID, b.DatasetID, key})
	rh := digest(b)
	e = coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		if er := authorize(tx, p, b.BrandID, b.ModuleID, b.ApplicationID, "execute"); er != nil {
			return er
		}
		if er := warehouseGrant(tx, p, b.DatasetID, true); er != nil {
			return er
		}
		d, er := warehouseDataset(lock(tx), b.DatasetID, b.SchemaVersion)
		if er != nil {
			return er
		}
		if er = warehouseRows(d, b.BrandID, data.Rows); er != nil {
			return er
		}
		var cached IdempotencyRecord
		er = tx.First(&cached, "key_hash = ?", kh).Error
		if er == nil && cached.RequestHash != rh {
			return fail("IDEMPOTENCY_CONFLICT", 409)
		}
		if er != nil && !errors.Is(er, gorm.ErrRecordNotFound) {
			return er
		}
		er = lock(tx).Where("dataset_id = ? AND brand_id = ? AND batch_id = ?", b.DatasetID, b.BrandID, b.BatchID).First(&op).Error
		if er == nil {
			if op.SHA256 != b.SHA256 || op.TaskID != b.TaskID || op.ApplicationID != b.ApplicationID || op.DataRef != b.DataRef || op.ModuleID != b.ModuleID {
				return fail("IDEMPOTENCY_CONFLICT", 409)
			}
			return nil
		}
		if !errors.Is(er, gorm.ErrRecordNotFound) {
			return er
		}
		if cached.KeyHash != "" {
			return fail("IDEMPOTENCY_CONFLICT", 409)
		}
		op = WarehouseOperation{ID: newID(), DatasetID: b.DatasetID, BrandID: b.BrandID, BatchID: b.BatchID, ApplicationID: b.ApplicationID, ModuleID: b.ModuleID, TaskID: b.TaskID, DataRef: b.DataRef, SHA256: b.SHA256, State: "ACCEPTED", CreatedAt: now()}
		if er = tx.Create(&op).Error; er != nil {
			if errors.Is(er, gorm.ErrDuplicatedKey) {
				return fail("IDEMPOTENCY_CONFLICT", 409)
			}
			return er
		}
		if er = tx.Create(&IdempotencyRecord{KeyHash: kh, RequestHash: rh, Response: string(mustJSON(map[string]any{"operation_id": op.ID})), CreatedAt: now()}).Error; er != nil {
			if errors.Is(er, gorm.ErrDuplicatedKey) {
				return fail("IDEMPOTENCY_CONFLICT", 409)
			}
			return er
		}
		if er = audit(tx, p, "warehouse.write.accepted", b.BrandID, b.ApplicationID, "success", map[string]any{"operation_id": op.ID}); er != nil {
			return er
		}
		created = true
		return nil
	})
	if e != nil {
		a.error(w, e)
		return
	}
	if !created {
		a.respond(w, Result{Status: 202, Body: warehouseView(op)})
		return
	}
	// ACCEPTED + batch identity are durable before crossing the adapter boundary.
	// Any crash or error after this point may only recover by original-ID readback.
	state, ref, code := "UNKNOWN", "", "OUTCOME_UNKNOWN"
	if er := adapter.Write(op.ID, b.DatasetID, b.BrandID, b.BatchID, data.Rows); er == nil {
		if readback, er := adapter.Readback(op.ID); er == nil && readback != "" {
			state, ref, code = "COMMITTED", readback, ""
		}
	}
	// The adapter may already have committed. Record its result even if the client disconnects.
	finalize, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	e = coreTransaction(a.DB.WithContext(finalize), func(tx *gorm.DB) error {
		changed, err := persistWarehouseOutcome(tx, &op, state, ref, code)
		if err != nil || !changed {
			return err
		}
		status := "partial"
		if state == "COMMITTED" {
			status = "success"
		}
		return audit(tx, p, "warehouse.write.result", b.BrandID, b.ApplicationID, status, map[string]any{"operation_id": op.ID, "state": state})
	})
	if e != nil {
		a.error(w, unknown("OUTCOME_UNKNOWN"))
		return
	}
	a.respond(w, Result{Status: 202, Body: warehouseView(op)})
}
