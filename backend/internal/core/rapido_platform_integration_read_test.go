//go:build baseplatform

package core

import (
	"bufio"
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// Started only as a private child of the loopback integration test. Identity
// values are synthetic, ephemeral, and passed in memory over the test pipe.
func TestRapidoPlatformLoopback(t *testing.T) {
	if os.Getenv("RAPIDO_PROMOTION_TEST_PIPE") != "1" {
		t.Skip("requires the isolated Python HTTP driver")
	}
	f := platformFixture(t, "view", "execute")
	seed := testApp(t)
	admin, err := NewApp(seed.Config, f.a.DB, &MemoryVault{}, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	peer := Employee{ID: "peer", Name: "Synthetic second operator", Status: "ACTIVE", Revision: 1}
	if err := f.a.DB.Create(&peer).Error; err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "/modules/P3", "/modules/P4"} {
		mgWrite(t, admin, "PUT", "/employees/peer/brands/"+f.brand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "synthetic HTTP fixture"}, 200)
	}
	for _, module := range []string{"P3", "P4"} {
		if err := f.a.DB.Take(&peer, "id = ?", "peer").Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, admin, "POST", "/employees/peer/grants", map[string]any{"brand_id": f.brand, "module_id": module, "application_id": promotionApp(module), "actions": []string{"view", "execute"}, "expected_revision": peer.Revision, "reason": "synthetic HTTP fixture"}, 201)
	}
	sessions := map[string]map[string]string{}
	for _, employee := range []string{"user", "peer", "admin"} {
		token, csrf := portableTestProof(t), portableTestProof(t)
		if err := f.a.DB.Create(&LoginSession{EmployeeID: employee, SessionHash: textHash(token), CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
		sessions[employee] = map[string]string{"session": token, "csrf": csrf}
	}
	server := httptest.NewServer(f.a)
	defer server.Close()
	send := func(v any) {
		if err := json.NewEncoder(os.Stdout).Encode(v); err != nil {
			t.Fatal("private response unavailable")
		}
	}
	send(map[string]any{"core_url": server.URL, "public_origin": f.a.Config.PublicOrigin, "sessions": sessions, "workload_bearer": f.workload,
		"pilots": []threeBrandHTTPPilot{{"rapido", "RAPIDO", f.brand, f.app, f.shop, "Synthetic RAPIDO", f.workspace}}})
	input := bufio.NewScanner(os.Stdin)
	for input.Scan() {
		switch input.Text() {
		case "stop":
			return
		case "audit":
			var events []AuditEvent
			if err := f.a.DB.Where("brand_id = ? AND action LIKE ?", f.brand, "p_.rapido.promotion.%").Order("occurred_at ASC").Find(&events).Error; err != nil {
				t.Fatal(err)
			}
			send(events)
		case "revoke-p4":
			result := f.a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ? AND status = ?", "user", f.app, "ACTIVE").Update("status", "REVOKED")
			if result.Error != nil || result.RowsAffected != 1 {
				t.Fatal("synthetic revocation failed")
			}
			send(map[string]any{"revoked": true})
		default:
			t.Fatal("unexpected test request")
		}
	}
	if input.Err() != nil {
		t.Fatal("test channel unavailable")
	}
}
