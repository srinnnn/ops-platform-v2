package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const promotionTestPath = "/rapido/promotions"
const promotionTestActivity = "1234567890abcdef1234567890abcdef"

func rapidoPromotionTestApp(t *testing.T, actions ...string) *App {
	t.Helper()
	a := testApp(t)
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&Brand{ID: rapidoSITBrand, Name: "Synthetic RAPIDO", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	all := []string{"view", "execute"}
	if len(actions) == 0 {
		actions = all
	}
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": rapidoPromotionApp, "module_id": "P3", "name": "Synthetic promotions", "actions": all}, 201)
	mgWrite(t, a, "PUT", "/brands/"+rapidoSITBrand+"/applications/"+rapidoPromotionApp, map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	for _, suffix := range []string{"", "/modules/P3"} {
		mgWrite(t, a, "PUT", "/employees/user/brands/"+rapidoSITBrand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	}
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": rapidoSITBrand, "module_id": "P3", "application_id": rapidoPromotionApp, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 201)
	return a
}

func promotionTestInput(name string) map[string]any {
	s := map[string]any{
		"schema": "rapido-promotion-v1", "state": "DRAFT", "brand_id": rapidoSITBrand, "shop_id": rapidoPromotionShop,
		"name": name, "starts_at": "2026-12-22T00:00:00+08:00", "ends_at": "2026-12-24T23:59:59+08:00",
		"kind": "AMOUNT_OFF", "tiers": []any{map[string]any{"threshold": "99.00", "value": "1.00"}},
		"scope": "SELECTED", "codes": []string{"01a", "1A"}, "enabled": true, "period": "DAILY", "time_limit": false,
		"members": "ALL", "allow_coupon": true, "allow_points": false, "allow_cash_coupon": false,
		"restore_market_price": false, "allow_red_packet": false, "allow_balance": false,
	}
	return promotionTestBody(s)
}

func promotionTestBody(s map[string]any) map[string]any {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		panic(err)
	}
	return map[string]any{"standard": s, "standard_sha256": textHash(strings.TrimSuffix(buf.String(), "\n"))}
}

func TestRapidoPromotionVersionHistory(t *testing.T) {
	a := rapidoPromotionTestApp(t)
	base := promotionTestPath + "/" + promotionTestActivity
	first, second := base+"/1", base+"/2"
	input := promotionTestInput("夏季 <A> & B 😀")
	// Independent digest from Python P3 rapido_preview + api._json_bytes.
	const digest = "5c6504a15324689593ff379d7aa446ff064a840511cf7cbb752587a8999023a8"
	if input["standard_sha256"] != digest {
		t.Fatal("P3 fixture drift")
	}
	mgRequest(t, a, "PUT", second, "user", "", input, 409)
	mgRequest(t, a, "GET", first, "user", "", nil, 404)
	saved := mgRequest(t, a, "PUT", first, "user", "", input, 200)
	_, err := time.Parse(time.RFC3339Nano, saved["confirmed_at"].(string))
	if err != nil || saved["confirmed_by"] != "user" || saved["activity_id"] != promotionTestActivity ||
		saved["version"] != float64(1) || saved["standard_sha256"] != digest || saved["standard"].(map[string]any)["name"] != "夏季 <A> & B 😀" {
		t.Fatalf("confirmation did not bind snapshot to employee, version and time: %v", saved)
	}
	changed := promotionTestInput("下一场")
	mgRequest(t, a, "PUT", first, "user", "", changed, 409)
	mgRequest(t, a, "PUT", second, "user", "", changed, 200)
	for _, method := range []string{"GET", "PUT"} {
		got := mgRequest(t, a, method, first, "user", "", input, 200)
		if !reflect.DeepEqual(saved, got) {
			t.Fatalf("version drift after %s: %v", method, got)
		}
	}
	history := mgRequest(t, a, "GET", promotionTestPath, "user", "", nil, 200)
	rows := history["items"].([]any)
	if len(rows) != 2 || history["next_cursor"] != nil || rows[0].(map[string]any)["name"] != "下一场" ||
		rows[0].(map[string]any)["version"] != float64(2) || rows[1].(map[string]any)["standard"] != nil {
		t.Fatalf("history mismatch: %v", history)
	}
	var count int64
	if err := a.DB.Model(&AuditEvent{}).Where("action = ? AND actor_id = ? AND application_id = ?", "p3.rapido.promotion.confirm", "user", rapidoPromotionApp).Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("expected exactly 2 confirmations, got %d, %v", count, err)
	}
	mgRequest(t, a, "GET", first, "admin", "", nil, 404)
	mgRequest(t, a, "PUT", second, "admin", "", input, 409)
	if got := mgRequest(t, a, "GET", promotionTestPath, "admin", "", nil, 200); len(got["items"].([]any)) != 0 {
		t.Fatal("other employee's list leaked")
	}
	mgRequest(t, a, "PUT", first, "admin", "", changed, 200)
	if got := mgRequest(t, a, "GET", first, "user", "", nil, 200); !reflect.DeepEqual(saved, got) {
		t.Fatal("another employee replaced this version")
	}
}

func TestRapidoPromotionGuards(t *testing.T) {
	a := rapidoPromotionTestApp(t, "view")
	base := promotionTestPath + "/" + promotionTestActivity + "/1"
	input := promotionTestInput("test")
	mgRequest(t, a, "GET", promotionTestPath, "user", "", nil, 200)
	mgRequest(t, a, "PUT", base, "user", "", input, 403)
	mgRequest(t, a, "PUT", base, "missing", "", input, 401)
	if err := a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", "user", rapidoPromotionApp).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", promotionTestPath, "user", "", nil, 403)
	mgRequest(t, a, "GET", base, "user", "", nil, 403)
	for _, suffix := range []string{"0", "01", "-1", "9223372036854775808", "1?employee_id=user"} {
		mgRequest(t, a, "PUT", promotionTestPath+"/"+promotionTestActivity+"/"+suffix, "admin", "", input, 422)
	}
	mgRequest(t, a, "PUT", promotionTestPath+"/"+strings.ToUpper(promotionTestActivity)+"/1", "admin", "", input, 422)
	for _, query := range []string{"cursor=-1", "cursor=100&cursor=2", "employee_id=user"} {
		mgRequest(t, a, "GET", promotionTestPath+"?"+query, "admin", "", nil, 422)
	}
	for key, value := range map[string]any{"brand_id": "another", "shop_id": "another", "state": "APPROVED", "schema": "other", "confirmed_by": "admin", "tiers": []any{}, "codes": nil, "enabled": 1} {
		s := promotionTestInput("test")["standard"].(map[string]any)
		s[key] = value
		mgRequest(t, a, "PUT", base, "admin", "", promotionTestBody(s), 422)
	}
	input["standard_sha256"] = strings.Repeat("a", 64)
	mgRequest(t, a, "PUT", base, "admin", "", input, 422)
	input = promotionTestInput("test")
	input["confirmed_by"] = "user"
	mgRequest(t, a, "PUT", base, "admin", "", input, 422)
	mgRequest(t, a, "GET", base, "admin", "", nil, 404)

	normal, err := NewApp(a.Config, a.DB, &MemoryVault{}, &SessionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{{"GET", promotionTestPath}, {"GET", base}, {"PUT", base}} {
		req := httptest.NewRequest(pair[0], "/api/core/v1"+pair[1], nil)
		if _, pattern := normal.Mux.Handler(req); pattern != "" {
			t.Fatalf("registered synthetic route for ordinary identity: %s", pattern)
		}
	}
}

func TestRapidoPromotionAuditRollbackAndIntegrity(t *testing.T) {
	a := rapidoPromotionTestApp(t)
	path := promotionTestPath + "/" + promotionTestActivity + "/1"
	body := promotionTestInput("test")
	if err := a.DB.Exec("CREATE TRIGGER block_confirmation BEFORE INSERT ON audit_events WHEN NEW.action='p3.rapido.promotion.confirm' BEGIN SELECT RAISE(ABORT,'fixture'); END").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "PUT", path, "user", "", body, 503)
	mgRequest(t, a, "GET", path, "user", "", nil, 404)
	if err := a.DB.Exec("DROP TRIGGER block_confirmation").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "PUT", path, "user", "", body, 200)
	for _, field := range []string{"payload", "summary"} {
		if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", promotionTestActivity).Update(field, "{}").Error; err != nil {
			t.Fatal(err)
		}
		mgRequest(t, a, "GET", path, "user", "", nil, 503)
		mgRequest(t, a, "PUT", path, "user", "", body, 503)
	}
	mgRequest(t, a, "GET", promotionTestPath, "user", "", nil, 503)
}

func TestRapidoPromotionConcurrentConfirmations(t *testing.T) {
	a := rapidoPromotionTestApp(t)
	path := rapidoPromotionPath + "/" + promotionTestActivity + "/1"
	start := make(chan struct{})
	codes := make(chan int, 2)
	for _, name := range []string{"One", "Two"} {
		raw, err := json.Marshal(promotionTestInput(name))
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			r := httptest.NewRequest("PUT", path, bytes.NewReader(raw))
			r.Header.Set("X-Synthetic-Identity", "user")
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			<-start
			a.ServeHTTP(w, r)
			codes <- w.Code
		}()
	}
	close(start)
	status := map[int]int{}
	status[<-codes]++
	status[<-codes]++
	if status[200] != 1 || status[409] != 1 {
		t.Fatalf("expected only one winner, got %v", status)
	}
}

func TestRapidoPromotionPagingAndLargeSnapshot(t *testing.T) {
	a := rapidoPromotionTestApp(t)
	base := promotionTestPath + "/" + promotionTestActivity
	input := promotionTestInput("large")
	s := input["standard"].(map[string]any)
	codes := make([]string, 10001)
	for i := range codes {
		codes[i] = fmt.Sprintf("00A%05d", i)
	}
	s["codes"] = codes
	mgRequest(t, a, "PUT", base+"/1", "user", "", promotionTestBody(s), 200)
	for i := 2; i <= workspacePageSize+1; i++ {
		mgRequest(t, a, "PUT", base+"/"+strconv.Itoa(i), "user", "", promotionTestInput("next"), 200)
	}
	page := mgRequest(t, a, "GET", promotionTestPath, "user", "", nil, 200)
	if len(page["items"].([]any)) != workspacePageSize || page["next_cursor"] == nil {
		t.Fatal("expected full first page")
	}
	last := mgRequest(t, a, "GET", promotionTestPath+"?cursor="+page["next_cursor"].(string), "user", "", nil, 200)
	rows := last["items"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["name"] != "large" || last["next_cursor"] != nil {
		t.Fatal("missing or repeated oldest snapshot")
	}
	snapshot := mgRequest(t, a, "GET", base+"/1", "user", "", nil, 200)["standard"].(map[string]any)
	stored := snapshot["codes"].([]any)
	if len(stored) != len(codes) || stored[len(stored)-1] != codes[len(codes)-1] {
		t.Fatal("snapshot codes were truncated")
	}
}
