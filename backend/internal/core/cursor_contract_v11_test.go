package core

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func cvLedgerCount(t *testing.T, a *App) int64 {
	t.Helper()
	var n int64
	if err := a.DB.Model(&CursorConsumption{}).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}
func cvBusinessSnapshot(t *testing.T, a *App) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, model := range modelList() {
		st := &gorm.Statement{DB: a.DB}
		if err := st.Parse(model); err != nil {
			t.Fatal(err)
		}
		slice := reflect.New(reflect.SliceOf(reflect.TypeOf(model).Elem())).Interface()
		keys := []string{}
		for _, f := range st.Schema.PrimaryFields {
			keys = append(keys, f.DBName)
		}
		if err := a.DB.Order(strings.Join(keys, ",")).Find(slice).Error; err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(slice)
		if err != nil {
			t.Fatal(err)
		}
		out[st.Schema.Table] = string(raw)
	}
	return out
}
func cvAssertBusinessUnchanged(t *testing.T, a *App, before map[string]string) {
	t.Helper()
	after := cvBusinessSnapshot(t, a)
	if !reflect.DeepEqual(before, after) {
		for table, rows := range before {
			if after[table] != rows {
				t.Errorf("GET changed business table %s", table)
			}
		}
	}
}
func cvDecode(t *testing.T, token string) managementReadCursor {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) < 32 {
		t.Fatal("invalid fixture cursor")
	}
	var c managementReadCursor
	if err = json.Unmarshal(raw[:len(raw)-32], &c); err != nil {
		t.Fatal(err)
	}
	return c
}
func cvIssue(t *testing.T, a *App, bid string) (string, string) {
	t.Helper()
	base := mrPaths(bid)[2] + "?limit=1"
	out := mgRequest(t, a, "GET", base, "admin", "", nil, 200)
	token, ok := out["next_cursor"].(string)
	if !ok || token == "" {
		t.Fatal("missing fixture continuation")
	}
	return base, token
}
func cvError(t *testing.T, out map[string]any, code, outcome string) {
	t.Helper()
	e, ok := out["error"].(map[string]any)
	if !ok {
		t.Fatal("missing error envelope", out)
	}
	requestID, hasID := e["request_id"].(string)
	if e["code"] != code || e["outcome"] != outcome || e["retryable"] != false || !hasID || requestID == "" {
		t.Fatal("incorrect error envelope", out)
	}
	if strings.Contains(e["message"].(string), "synthetic-private") {
		t.Fatal("driver detail leaked")
	}
}
func TestCursorContractV11NonConsumingRequestsNeverWriteLedger(t *testing.T) {
	for _, mode := range []string{"application_first_page_with_next", "application_first_page_without_next", "first_page_with_next", "first_page_without_next", "single_relation", "anonymous", "unknown_identity", "disabled_employee", "ordinary_employee", "delegated_employee", "service_identity", "bad_signature", "expired", "wrong_limit", "wrong_filter", "wrong_employee", "wrong_brand", "old_epoch"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			base, token := cvIssue(t, a, bid)
			path := base + "&cursor=" + url.QueryEscape(token)
			actor, status := "admin", 422
			switch mode {
			case "application_first_page_with_next":
				if err := a.DB.Create(&Application{ID: "cursor-app-fixture", ModuleID: "P2", Name: "synthetic", Active: true, Revision: 1}).Error; err != nil {
					t.Fatal(err)
				}
				path, status = mrPaths(bid)[0]+"?limit=1", 200
			case "application_first_page_without_next":
				path, status = mrPaths(bid)[0], 200
			case "first_page_with_next":
				path, status = base, 200
			case "first_page_without_next":
				path, status = mrPaths(bid)[2]+"?module_id=P1", 200
			case "single_relation":
				path, status = mrPaths(bid)[1], 200
			case "anonymous":
				actor, status = "", 401
			case "unknown_identity":
				actor, status = "unregistered-fixture", 401
			case "disabled_employee":
				mrUpdate(t, a, &Employee{}, "id = ?", "admin", map[string]any{"status": "INACTIVE"})
				status = 401
			case "ordinary_employee":
				actor, status = "user", 403
			case "delegated_employee":
				mgAllow(t, a, bid, 1, nil, []string{"employee.grant.manage"})
				actor, status = "user", 403
			case "service_identity":
				a.Identity.(*SyntheticIdentity).Principals["service-fixture"] = Principal{Subject: "service-fixture", Kind: "service", EmployeeID: "admin"}
				actor, status = "service-fixture", 403
			case "bad_signature":
				raw, _ := base64.RawURLEncoding.DecodeString(token)
				raw[len(raw)-1] ^= 1
				path = base + "&cursor=" + base64.RawURLEncoding.EncodeToString(raw)
			case "expired":
				c := cvDecode(t, token)
				c.Expires = now().Add(-time.Microsecond)
				path = base + "&cursor=" + mrSignCursor(t, a, c)
			case "wrong_limit":
				path = strings.Replace(path, "limit=1", "limit=2", 1)
			case "wrong_filter":
				path += "&module_id=P2"
			case "wrong_employee":
				path = strings.Replace(path, "/user/", "/admin/", 1)
			case "wrong_brand":
				other := "other-" + newID()
				if err := a.DB.Create(&Brand{ID: other, Name: "synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
					t.Fatal(err)
				}
				path = strings.Replace(path, bid, other, 1)
			case "old_epoch":
				mrUpdate(t, a, &Brand{}, "id = ?", bid, map[string]any{"epoch": 2, "revision": 3})
			}
			before := cvBusinessSnapshot(t, a)
			mgRequest(t, a, "GET", path, actor, "", nil, status)
			if cvLedgerCount(t, a) != 0 {
				t.Fatal("non-consuming request wrote cursor ledger")
			}
			cvAssertBusinessUnchanged(t, a, before)
		})
	}
}
func TestCursorContractV11OnlyOperationalConsumptionIsWritten(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	beforeIssue := now()
	base, token := cvIssue(t, a, bid)
	afterIssue := now()
	c := cvDecode(t, token)
	if c.Expires.Before(beforeIssue.Add(5*time.Minute)) || c.Expires.After(afterIssue.Add(5*time.Minute)) {
		t.Fatal("issued cursor TTL is not five minutes")
	}
	before := cvBusinessSnapshot(t, a)
	mgRequest(t, a, "GET", base+"&cursor="+url.QueryEscape(token), "admin", "", nil, 200)
	var row CursorConsumption
	if err := a.DB.First(&row, "nonce = ?", c.Nonce).Error; err != nil {
		t.Fatal(err)
	}
	if row.Owner == "" || !row.ExpiresAt.Equal(c.Expires) || cvLedgerCount(t, a) != 1 {
		t.Fatal("not exactly one real operational consumption")
	}
	mgRequest(t, a, "GET", base+"&cursor="+url.QueryEscape(token), "admin", "", nil, 409)
	if cvLedgerCount(t, a) != 1 {
		t.Fatal("replay wrote extra record")
	}
	cvAssertBusinessUnchanged(t, a, before)
}
func TestCursorContractV11UncommittedFailuresCanRetry(t *testing.T) {
	for _, mode := range []string{"insert_error", "owner_read_error", "wrong_owner"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			base, token := cvIssue(t, a, bid)
			path := base + "&cursor=" + url.QueryEscape(token)
			before := cvBusinessSnapshot(t, a)
			selects := 0
			if err := a.DB.Callback().Query().Before("gorm:query").Register("test:v11_query", func(tx *gorm.DB) {
				if tx.Statement.Table == "module_memberships" {
					selects++
				}
				if mode == "owner_read_error" && tx.Statement.Table == "cursor_consumptions" {
					tx.AddError(errors.New("synthetic-private-owner-read"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Callback().Create().Before("gorm:create").Register("test:v11_insert", func(tx *gorm.DB) {
				if mode == "insert_error" && tx.Statement.Table == "cursor_consumptions" {
					tx.AddError(errors.New("synthetic-private-insert"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Callback().Query().After("gorm:query").Register("test:v11_owner", func(tx *gorm.DB) {
				if mode == "wrong_owner" && tx.Statement.Table == "cursor_consumptions" && tx.Error == nil {
					if row, ok := tx.Statement.Dest.(*CursorConsumption); ok {
						row.Owner = "synthetic-other-request"
					}
				}
			}); err != nil {
				t.Fatal(err)
			}
			status := 503
			if mode == "wrong_owner" {
				status = 409
			}
			out := mgRequest(t, a, "GET", path, "admin", "", nil, status)
			if status == 503 {
				cvError(t, out, "DEPENDENCY_UNAVAILABLE", "NOT_APPLIED")
			}
			if selects != 0 {
				t.Fatal("business SELECT ran before confirmed consumption")
			}
			if err := a.DB.Callback().Query().Remove("test:v11_query"); err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Callback().Query().Remove("test:v11_owner"); err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Callback().Create().Remove("test:v11_insert"); err != nil {
				t.Fatal(err)
			}
			if cvLedgerCount(t, a) != 0 {
				t.Fatal("uncommitted consumption persisted")
			}
			mgRequest(t, a, "GET", path, "admin", "", nil, 200)
			if cvLedgerCount(t, a) != 1 {
				t.Fatal("recovery did not consume exactly once")
			}
			cvAssertBusinessUnchanged(t, a, before)
		})
	}
}
func TestCursorContractV11UnknownCommitDoesNotProceedOrReplay(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	base, token := cvIssue(t, a, bid)
	path := base + "&cursor=" + url.QueryEscape(token)
	original := a.DB
	pool, err := original.DB()
	if err != nil {
		t.Fatal(err)
	}
	faultDB := original.Session(&gorm.Session{NewDB: true, Initialized: true})
	faultDB.Statement.ConnPool = &lostReceiptPool{pool}
	// Restore normal clone-on-query behavior after installing the fault pool;
	// Initialized sessions otherwise retain prior query model/conditions.
	a.DB = faultDB.Session(&gorm.Session{NewDB: true})
	defer func() { a.DB = original }()
	selects, attempts := 0, 0
	if err := a.DB.Callback().Query().Before("gorm:query").Register("test:v11_unknown_select", func(tx *gorm.DB) {
		if tx.Statement.Table == "module_memberships" {
			selects++
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Callback().Create().Before("gorm:create").Register("test:v11_unknown_insert", func(tx *gorm.DB) {
		if tx.Statement.Table == "cursor_consumptions" {
			attempts++
		}
	}); err != nil {
		t.Fatal(err)
	}
	out := mgRequest(t, a, "GET", path, "admin", "", nil, 503)
	cvError(t, out, "DEPENDENCY_UNAVAILABLE", "UNKNOWN")
	if selects != 0 || attempts != 1 {
		t.Fatal("unknown consumption proceeded or automatically retried", selects, attempts)
	}
	// Test-only readback proves this injected receipt loss followed a commit. The
	// handler itself must not infer it, delete the row or query business data.
	a.DB = original
	if cvLedgerCount(t, a) != 1 {
		t.Fatal("committed receipt-loss fixture was deleted")
	}
	if err := a.DB.Callback().Query().Remove("test:v11_unknown_select"); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Callback().Create().Remove("test:v11_unknown_insert"); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", path, "admin", "", nil, 409)
}
func TestCursorContractV11CleanupBoundaryInIsolatedFixture(t *testing.T) {
	// Unit-call only against a new testApp database. No cleanup-auth CLI, approved
	// operator environment, existing application database or production is used.
	for _, failDelete := range []bool{false, true} {
		t.Run(map[bool]string{false: "expiry_only", true: "failure_preserves_authorization"}[failDelete], func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			expired, valid := newID(), newID()
			if err := a.DB.Create(&[]CursorConsumption{{Nonce: expired, Owner: newID(), ExpiresAt: now().Add(-time.Minute)}, {Nonce: valid, Owner: newID(), ExpiresAt: now().Add(time.Minute)}}).Error; err != nil {
				t.Fatal(err)
			}
			before := cvBusinessSnapshot(t, a)
			if failDelete {
				if err := a.DB.Callback().Delete().Before("gorm:delete").Register("test:v11_cleanup_fault", func(tx *gorm.DB) {
					if tx.Statement.Table == "cursor_consumptions" {
						tx.AddError(errors.New("synthetic-private-cleanup"))
					}
				}); err != nil {
					t.Fatal(err)
				}
			}
			err := a.CleanupAuth()
			if failDelete && err == nil {
				t.Fatal("cleanup failure hidden")
			}
			if !failDelete && err != nil {
				t.Fatal(err)
			}
			if failDelete {
				if err := a.DB.Callback().Delete().Remove("test:v11_cleanup_fault"); err != nil {
					t.Fatal(err)
				}
			}
			var keep CursorConsumption
			if err := a.DB.First(&keep, "nonce = ?", valid).Error; err != nil {
				t.Fatal("valid consumption removed", err)
			}
			want := int64(1)
			if failDelete {
				want = 2
			}
			if cvLedgerCount(t, a) != want {
				t.Fatal("incorrect expiry cleanup range")
			}
			mgRequest(t, a, "GET", mrPaths(bid)[1], "admin", "", nil, 200)
			mgRequest(t, a, "GET", mrPaths(bid)[1], "user", "", nil, 403)
			cvAssertBusinessUnchanged(t, a, before)
			if !failDelete {
				expiredCursor := mrSignCursor(t, a, managementReadCursor{Version: 2, Context: "expired-fixture", Nonce: expired, After: "P1", Expires: now().Add(-time.Minute)})
				_, err := a.managementPages.after(context.Background(), expiredCursor, "expired-fixture")
				mrCursorError(t, err, "CURSOR_INVALID", 422)
				if cvLedgerCount(t, a) != 1 {
					t.Fatal("cleaned expired cursor was resurrected")
				}
			}
		})
	}
}
func TestCursorContractV11GetDoesNotCleanExpiredLedger(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	row := CursorConsumption{Nonce: newID(), Owner: newID(), ExpiresAt: now().Add(-time.Minute)}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", mrPaths(bid)[2]+"?limit=1", "admin", "", nil, 200)
	if cvLedgerCount(t, a) != 1 {
		t.Fatal("GET performed cleanup")
	}
}

// Keep the declared error Envelope contract observable through a real handler.
func TestCursorContractV11InvalidSignatureEnvelope(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	r := httptest.NewRequest(http.MethodGet, "/api/core/v1"+mrPaths(bid)[2]+"?cursor=tampered", nil)
	r.Header.Set("X-Synthetic-Identity", "admin")
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != 422 {
		t.Fatal(w.Code)
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	cvError(t, out, "CURSOR_INVALID", "NOT_APPLIED")
}
