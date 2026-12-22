// Mounted into internal/core only by the opt-in browser test's Go overlay.
package core

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

type offlineTransport struct{}

func (offlineTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("no remote services in the browser fixture")
}

func TestPromotionBrowserLoopback(t *testing.T) {
	seed := testApp(t)
	actions := []string{"view", "execute", "file.upload", "file.download"}
	rows := []any{
		&Brand{ID: bapeToolkitBrand, Name: "BAPE", Status: "ACTIVE", VerificationStatus: "VERIFIED", Revision: 1, Epoch: 1},
		&BrandMembership{EmployeeID: "user", BrandID: bapeToolkitBrand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: bapeToolkitBrand, ModuleID: "P3", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
	}
	for id, name := range map[string]string{bapePromotionApp: "优惠活动配置", bapePriceApp: "售价调整"} {
		rows = append(rows,
			&Application{ID: id, ModuleID: "P3", Name: name, Actions: actions, Active: true, Revision: 1},
			&BrandApplication{BrandID: bapeToolkitBrand, ApplicationID: id, Active: true, Revision: 1},
			&Grant{ID: id, EmployeeID: "user", BrandID: bapeToolkitBrand, ModuleID: "P3", ApplicationID: id,
				Actions: actions, Status: "ACTIVE", Epoch: 1, Revision: 1, StartsAt: syntheticGrantStart()},
		)
	}
	for _, row := range rows {
		if err := seed.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}

	app := newPromotionWorkspaceTestApp(t, seed, os.Getenv("PROMOTION_TEST_PROOF"))
	private := app.registerBAPEShops(&http.Client{Transport: offlineTransport{}}, "https://fixture.invalid")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, promotionPath) {
			private.ServeHTTP(w, r)
			return
		}
		if r.Method != http.MethodGet {
			http.Error(w, "read only", http.StatusMethodNotAllowed)
			return
		}
		r.Header.Set("X-Synthetic-Identity", "user")
		if r.URL.Path == "/api/core/v1/me/workbench-task-entry" ||
			(r.URL.Path == "/api/core/v1/me/permissions" && r.URL.Query().Get("application_id") == bapePromotionApp) {
			private.ServeHTTP(w, r)
			return
		}
		app.ServeHTTP(w, r)
	}))
	defer server.Close()

	// The parent owns stdin. EOF also shuts us down if the test runner exits early.
	if err := os.WriteFile(os.Getenv("PROMOTION_TEST_URL"), []byte(server.URL), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(io.Discard, os.Stdin); err != nil {
		t.Fatal(err)
	}
}
