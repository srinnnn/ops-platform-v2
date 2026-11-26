package core

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"net/url"
	"sync"
	"testing"
	"time"
)

func mrPeer(a *App) *App {
	// Independent application state sharing only the database and controlled key.
	peer := &App{DB: a.DB, cursorKey: append([]byte(nil), a.cursorKey...)}
	peer.managementPages = &managementReadPages{app: peer}
	return peer
}
func mrCursorError(t *testing.T, err error, code string, status int) {
	t.Helper()
	var api *APIError
	if !errors.As(err, &api) || api.Code != code || api.Status != status {
		t.Fatalf("want %s/%d, got %v", code, status, err)
	}
}
func mrSignCursor(t *testing.T, a *App, c managementReadCursor) string {
	t.Helper()
	data, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	mac := hmac.New(sha256.New, a.cursorKey)
	mac.Write(data)
	return base64.RawURLEncoding.EncodeToString(append(data, mac.Sum(nil)...))
}
func TestManagementReadCursorSharedLedgerAtomicReplay(t *testing.T) {
	a := testApp(t)
	peer := mrPeer(a)
	token, err := a.managementPages.next("scope", "P1")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 10)
	for i := range 10 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			pages := a.managementPages
			if i%2 == 1 {
				pages = peer.managementPages
			}
			_, err := pages.after(context.Background(), token, "scope")
			results <- err
		}(i)
	}
	wg.Wait()
	close(results)
	success, conflicts := 0, 0
	for err := range results {
		if err == nil {
			success++
			continue
		}
		mrCursorError(t, err, "CURSOR_CONFLICT", 409)
		conflicts++
	}
	if success != 1 || conflicts != 9 {
		t.Fatal("non-atomic shared consumption", success, conflicts)
	}
	// Losing request/restart must not revive a committed consumption.
	restarted := mrPeer(a)
	_, err = restarted.managementPages.after(context.Background(), token, "scope")
	mrCursorError(t, err, "CURSOR_CONFLICT", 409)
	var count int64
	if err = a.DB.Model(&CursorConsumption{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("expected one persisted consumption", count, err)
	}
	// An issued but unconsumed cursor is usable after the issuer App is discarded.
	token, err = a.managementPages.next("scope", "P2")
	if err != nil {
		t.Fatal(err)
	}
	after, err := restarted.managementPages.after(context.Background(), token, "scope")
	if err != nil || after != "P2" {
		t.Fatal("restart lost pending continuation", after, err)
	}
}
func TestManagementReadCursorExpiryKeyAndScope(t *testing.T) {
	a := testApp(t)
	token, err := a.managementPages.next("scope", "P1")
	if err != nil {
		t.Fatal(err)
	}
	_, err = a.managementPages.after(context.Background(), token, "other")
	mrCursorError(t, err, "CURSOR_INVALID", 422)
	wrong := mrPeer(a)
	wrong.cursorKey = []byte(newID() + newID())
	_, err = wrong.managementPages.after(context.Background(), token, "scope")
	mrCursorError(t, err, "CURSOR_INVALID", 422)
	expired := mrSignCursor(t, a, managementReadCursor{Version: 2, Context: "scope", After: "P1", Nonce: newID(), Expires: now().Add(-time.Minute)})
	_, err = a.managementPages.after(context.Background(), expired, "scope")
	mrCursorError(t, err, "CURSOR_INVALID", 422)
	var count int64
	if err = a.DB.Model(&CursorConsumption{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("invalid cursor wrote ledger", count, err)
	}
	if _, err = a.managementPages.after(context.Background(), token, "scope"); err != nil {
		t.Fatal("bad context/key attempt consumed correct cursor", err)
	}
}
func TestManagementReadCursorDependencyFailureIsNotConsumed(t *testing.T) {
	a := testApp(t)
	token, err := a.managementPages.next("scope", "P1")
	if err != nil {
		t.Fatal(err)
	}
	if err = a.DB.Callback().Create().Before("gorm:create").Register("test:cursor_ledger_failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "cursor_consumptions" {
			tx.AddError(errors.New("synthetic cursor dependency failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = a.managementPages.after(context.Background(), token, "scope"); err == nil {
		t.Fatal("ledger failure reported success")
	}
	if err = a.DB.Callback().Create().Remove("test:cursor_ledger_failure"); err != nil {
		t.Fatal(err)
	}
	if _, err = a.managementPages.after(context.Background(), token, "scope"); err != nil {
		t.Fatal("failed insert consumed cursor", err)
	}
}
func TestManagementReadSelectFailureDoesNotResurrectCursor(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	base := mrPaths(bid)[2] + "?limit=1"
	first := mgRequest(t, a, "GET", base, "admin", "", nil, 200)
	next := base + "&cursor=" + url.QueryEscape(first["next_cursor"].(string))
	if err := a.DB.Callback().Query().Before("gorm:query").Register("test:after_consume_failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "module_memberships" {
			tx.AddError(errors.New("synthetic post-consumption query failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", next, "admin", "", nil, 503)
	if err := a.DB.Callback().Query().Remove("test:after_consume_failure"); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", next, "admin", "", nil, 409)
	mgRequest(t, a, "GET", base, "admin", "", nil, 200)
}

func TestManagementReadCursorDuplicateFoundRowsCannotWin(t *testing.T) {
	a := testApp(t)
	token, err := a.managementPages.next("scope", "P1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.managementPages.after(context.Background(), token, "scope"); err != nil {
		t.Fatal(err)
	}
	// Simulate MySQL clientFoundRows reporting 1 for ON DUPLICATE KEY no-op.
	if err = a.DB.Callback().Create().After("gorm:create").Register("test:mysql_found_rows", func(tx *gorm.DB) {
		if tx.Statement.Table == "cursor_consumptions" && tx.Error == nil {
			tx.RowsAffected = 1
		}
	}); err != nil {
		t.Fatal(err)
	}
	_, err = a.managementPages.after(context.Background(), token, "scope")
	mrCursorError(t, err, "CURSOR_CONFLICT", 409)
}
