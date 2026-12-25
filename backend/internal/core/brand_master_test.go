package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func bmCreate(t *testing.T, a *App, name string, aliases ...string) map[string]any {
	t.Helper()
	if aliases == nil {
		aliases = []string{}
	}
	return mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": name, "aliases": aliases, "official_name": nil, "verification_status": "VERIFIED"}, 201)
}
func bmPatch(t *testing.T, a *App, id string, revision int, fields map[string]any, status int) map[string]any {
	t.Helper()
	fields["expected_revision"] = revision
	fields["reason"] = "synthetic change"
	return mgWrite(t, a, "PATCH", "/brands/"+id, fields, status)
}
func TestBrandMasterFieldsAndSearch(t *testing.T) {
	a := testApp(t)
	one := bmCreate(t, a, "Fictional Outfitters", "FO")
	id := one["brand_id"].(string)
	if id == "Fictional Outfitters" || one["display_name"] != "Fictional Outfitters" || one["official_name"] != nil || one["brand_status"] != "DISABLED" || one["status"] != "INACTIVE" {
		t.Fatal(one)
	}
	bmPatch(t, a, id, 1, map[string]any{"brand_status": "ENABLED", "official_name": "Synthetic Official"}, 200)
	for _, q := range []string{"fo", "%20FO%20", "fictional%20%20outfitters", "synthetic%20official"} {
		got := mgRequest(t, a, "GET", "/admin/brands?q="+q, "admin", "", nil, 200)
		items := got["items"].([]any)
		if len(items) != 1 || items[0].(map[string]any)["brand_id"] != id {
			t.Fatal(q, got)
		}
	}
	bmPatch(t, a, id, 2, map[string]any{"official_name": nil, "aliases": []string{}}, 200)
	got := mgRequest(t, a, "GET", "/brands/"+id, "admin", "", nil, 200)
	if got["official_name"] != nil || len(got["aliases"].([]any)) != 0 {
		t.Fatal(got)
	}
	mgRequest(t, a, "GET", "/admin/brands?q=fo", "admin", "", nil, 200)
	for _, body := range []map[string]any{{"display_name": " "}, {"display_name": "Fictional Outfitters"}, {"display_name": "fictional   outfitters"}, {"display_name": "Other", "aliases": []string{"Fictional Outfitters"}}} {
		code := 409
		if body["display_name"] == " " {
			code = 422
		}
		mgWrite(t, a, "POST", "/brands", body, code)
	}
	bmCreate(t, a, "Alias Owner", "Historical")
	mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": "Alias Other", "aliases": []string{" historical "}}, 409)
	mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": "Repeat", "aliases": []string{"X", " x "}}, 422)
	mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": "Unexpected", "brand_id": "chosen"}, 422)
	bmPatch(t, a, id, 3, map[string]any{"brand_id": "changed"}, 422)
	bmPatch(t, a, id, 3, map[string]any{"status": "ACTIVE", "brand_status": "DISABLED"}, 422)
	bmPatch(t, a, id, 3, map[string]any{"verification_status": "UNKNOWN"}, 422)
}
func TestBrandMasterCombinationAliases(t *testing.T) {
	old := sharedNames
	t.Cleanup(func() { sharedNames = old })
	for _, raw := range []string{"", "[]", `[["N&S","North"]]`, `[["N&S","North","north"]]`, `[["N&S","North","South"],["n&s","East","West"]]`} {
		sharedNames = readSharedNames(raw)
		if _, err := brandClaims(Brand{Name: "Intruder", ID: "id", VerificationStatus: "VERIFIED", Aliases: []string{"N&S"}}); err == nil {
			t.Fatal("unregistered pair admitted")
		}
	}
	sharedNames = readSharedNames(`[["N&S","North Valley","South Valley"],["E&W","East","West"]]`)
	if brandMatches(Brand{Name: "Intruder", Aliases: []string{"N&S"}}, "N&S") {
		t.Fatal("non-member matched")
	}

	a := testApp(t)
	for _, pair := range []struct {
		alias string
		names []string
	}{{"N&S", []string{"North Valley", "South Valley"}}, {"E&W", []string{"East", "West"}}} {
		for _, name := range pair.names {
			bmCreate(t, a, name, pair.alias)
		}
		r := httptest.NewRequest("GET", "/api/core/v1/admin/brands", nil)
		q := r.URL.Query()
		q.Set("q", pair.alias)
		r.URL.RawQuery = q.Encode()
		r.Header.Set("X-Synthetic-Identity", "admin")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		var got struct{ Items []Brand }
		if json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Items) != 2 {
			t.Fatal(w.Body.String())
		}
		mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": pair.alias}, 422)
		mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": "Wrong Owner", "aliases": []string{pair.alias}}, 422)
	}
	var count int64
	a.DB.Model(&Brand{}).Count(&count)
	if count != 4 {
		t.Fatal(count)
	}
	// A fragment of the combination must not make its other brand match.
	x := Brand{Name: "South Valley", Aliases: []string{"N&S"}}
	if brandMatches(x, "N&") {
		t.Fatal("combination substring leaked")
	}
}
func TestBrandMasterPermissionsDisableAndHistory(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	mgRequest(t, a, "POST", "/brands", "user", newID(), map[string]any{"display_name": "forbidden"}, 403)
	mgRequest(t, a, "PATCH", "/brands/"+bid, "user", newID(), map[string]any{"display_name": "forbidden", "expected_revision": 2, "reason": "synthetic"}, 403)
	other := bmCreate(t, a, "Unrelated")["brand_id"].(string)
	bmPatch(t, a, other, 1, map[string]any{"brand_status": "ENABLED"}, 200)
	mgAllow(t, a, bid, 1, nil, []string{"employee.grant.manage"})
	mgRequest(t, a, "PATCH", "/brands/"+other, "user", newID(), map[string]any{"display_name": "forbidden", "expected_revision": 2, "reason": "synthetic"}, 403)
	mgRequest(t, a, "GET", "/brands/"+other, "user", "", nil, 404)
	got := mgRequest(t, a, "GET", "/brands", "user", "", nil, 200)
	if len(got["items"].([]any)) != 1 {
		t.Fatal(got)
	}
	var before int64
	a.DB.Model(&AuditEvent{}).Count(&before)
	mgRequest(t, a, "GET", "/brands/"+bid, "user", "", nil, 200)
	var after int64
	a.DB.Model(&AuditEvent{}).Count(&after)
	if before != after {
		t.Fatal("GET created business audit")
	}
	bmPatch(t, a, bid, 2, map[string]any{"brand_status": "DISABLED"}, 200)
	mgRequest(t, a, "PUT", "/employees/user/brands/"+bid, "admin", newID(), map[string]any{"active": true, "expected_revision": 1, "expected_brand_epoch": 2, "reason": "synthetic"}, 403)
	// Disabling advanced the epoch: the old membership is hidden by existing access policy.
	mgRequest(t, a, "GET", "/brands/"+bid, "user", "", nil, 404)
	var memberships int64
	a.DB.Model(&BrandMembership{}).Where("brand_id = ?", bid).Count(&memberships)
	if memberships != 1 {
		t.Fatal("history deleted")
	}
	var events []AuditEvent
	a.DB.Where("brand_id = ? AND action IN ?", bid, []string{"BRAND_CREATED", "BRAND_DISABLED"}).Find(&events)
	if len(events) != 2 {
		t.Fatal(events)
	}
	for _, event := range events {
		if event.ActorID != "admin" || event.Details["revision"] == nil || event.Details["request_id"] == nil || event.Details["after"] == nil || event.OccurredAt.IsZero() {
			t.Fatal(event)
		}
	}
	bmPatch(t, a, bid, 2, map[string]any{"display_name": "stale"}, 409)
}
func TestBrandMasterAuditFailureRollsBackAndSanitizes(t *testing.T) {
	a := testApp(t)
	row := bmCreate(t, a, "Before", "Old")
	bid := row["brand_id"].(string)
	callback := "brand-test-audit-failure"
	a.DB.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "audit_events" {
			tx.AddError(errors.New("database password=synthetic-private-sentinel"))
		}
	})
	got := bmPatch(t, a, bid, 1, map[string]any{"display_name": "After", "aliases": []string{"New"}}, 503)
	raw, _ := json.Marshal(got)
	if strings.Contains(string(raw), "sentinel") || strings.Contains(string(raw), "password") {
		t.Fatal("database error leaked")
	}
	a.DB.Callback().Create().Remove(callback)
	var stored Brand
	a.DB.First(&stored, "id = ?", bid)
	if stored.Name != "Before" || stored.Revision != 1 || len(stored.Aliases) != 1 || stored.Aliases[0] != "Old" {
		t.Fatal(stored)
	}
	var claims int64
	a.DB.Model(&BrandSearchClaim{}).Where("key_hash IN ?", []string{digest(brandKey("After")), digest(brandKey("New"))}).Count(&claims)
	if claims != 0 {
		t.Fatal("claims survived rollback")
	}
	mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": "Before"}, 409)
	bmCreate(t, a, "After", "New")
}

func TestBrandMasterOfficialNameAuditKeepsBefore(t *testing.T) {
	a := testApp(t)
	id := bmCreate(t, a, "Audit Official")["brand_id"].(string)
	bmPatch(t, a, id, 1, map[string]any{"official_name": "Synthetic A"}, 200)
	bmPatch(t, a, id, 2, map[string]any{"official_name": "Synthetic B"}, 200)
	var events []AuditEvent
	if e := a.DB.Where("brand_id = ? AND action = ?", id, "BRAND_UPDATED").Order("occurred_at").Find(&events).Error; e != nil {
		t.Fatal(e)
	}
	if len(events) != 2 {
		t.Fatal(events)
	}
	change := events[1].Details
	if change["before"].(map[string]any)["official_name"] != "Synthetic A" || change["after"].(map[string]any)["official_name"] != "Synthetic B" {
		t.Fatal(change)
	}
}
func TestBrandMasterConcurrentRevision(t *testing.T) {
	a := testApp(t)
	bid := bmCreate(t, a, "Concurrent")["brand_id"].(string)
	start := make(chan struct{})
	codes := make(chan int, 2)
	var wg sync.WaitGroup
	for _, name := range []string{"Concurrent A", "Concurrent B"} {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			<-start
			body, _ := json.Marshal(map[string]any{"display_name": name, "expected_revision": 1, "reason": "concurrency"})
			r := httptest.NewRequest("PATCH", "/api/core/v1/brands/"+bid, bytes.NewReader(body))
			r.Header.Set("X-Synthetic-Identity", "admin")
			r.Header.Set("Idempotency-Key", newID())
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			codes <- w.Code
		}(name)
	}
	close(start)
	wg.Wait()
	close(codes)
	counts := map[int]int{}
	for code := range codes {
		counts[code]++
	}
	if counts[200] != 1 || counts[409] != 1 {
		t.Fatal(counts)
	}
	var row Brand
	a.DB.First(&row, "id = ?", bid)
	if row.Revision != 2 {
		t.Fatal(row)
	}
}

func TestBrandMasterNullAliasesRejected(t *testing.T) {
	a := testApp(t)
	mgWrite(t, a, "POST", "/brands", map[string]any{"display_name": "Null Alias", "aliases": nil}, 422)
	id := bmCreate(t, a, "Array Alias")["brand_id"].(string)
	bmPatch(t, a, id, 1, map[string]any{"aliases": nil, "display_name": "Changed"}, 422)
	var b Brand
	a.DB.First(&b, "id = ?", id)
	if b.Name != "Array Alias" || b.Revision != 1 {
		t.Fatal(b)
	}
}

func TestBrandMasterConcurrentUniqueClaims(t *testing.T) {
	for _, alias := range []bool{false, true} {
		t.Run(map[bool]string{false: "display", true: "alias"}[alias], func(t *testing.T) {
			a := testApp(t)
			start := make(chan struct{})
			codes := make(chan int, 2)
			var wg sync.WaitGroup
			for i, name := range []string{"Unique A", "Unique B"} {
				wg.Add(1)
				go func(i int, name string) {
					defer wg.Done()
					<-start
					payload := map[string]any{"display_name": name}
					words := []string{" Shared   Synthetic ", "shared synthetic"}
					if alias {
						payload["aliases"] = []string{words[i]}
					} else {
						payload["display_name"] = words[i]
					}
					raw, _ := json.Marshal(payload)
					r := httptest.NewRequest("POST", "/api/core/v1/brands", bytes.NewReader(raw))
					r.Header.Set("X-Synthetic-Identity", "admin")
					r.Header.Set("Idempotency-Key", newID())
					w := httptest.NewRecorder()
					a.ServeHTTP(w, r)
					codes <- w.Code
				}(i, name)
			}
			close(start)
			wg.Wait()
			close(codes)
			counts := map[int]int{}
			for c := range codes {
				counts[c]++
			}
			if counts[201] != 1 || counts[409] != 1 {
				t.Fatal(counts)
			}
			var brands []Brand
			a.DB.Find(&brands)
			if len(brands) != 1 {
				t.Fatal("loser survived", brands)
			}
			var audits int64
			a.DB.Model(&AuditEvent{}).Where("action = ?", "BRAND_CREATED").Count(&audits)
			if audits != 1 {
				t.Fatal("loser audit survived", audits)
			}
			var claims []BrandSearchClaim
			a.DB.Find(&claims)
			expected := 1
			if alias {
				expected = 2
			}
			if len(claims) != expected {
				t.Fatal("loser claims survived", claims)
			}
			for _, c := range claims {
				if c.Owner != brands[0].ID {
					t.Fatal("wrong owner", c)
				}
			}
		})
	}
}
