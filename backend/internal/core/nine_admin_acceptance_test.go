package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
)

// All identities in this test are synthetic and only exist in isolated SQLite.
func TestNineSyntheticRegisteredAdministratorsAndNoAutoRegistration(t *testing.T) {
	f := oidcTestFixture(t)
	enableDomainAccountFixture(t, f.app)
	for i := 1; i <= 9; i++ {
		employeeID := fmt.Sprintf("synthetic-admin-%02d", i)
		account := fmt.Sprintf("synthetic-admin-%02d.example", i)
		subject := fmt.Sprintf("synthetic-subject-%02d", i)
		if err := f.app.DB.Create(&Employee{ID: employeeID, Name: fmt.Sprintf("Synthetic %02d", i), Status: "ACTIVE", Superadmin: true, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := f.app.registerUACDomainAccount(employeeID, account, syntheticOperatorIdentity); err != nil {
			t.Fatal(err)
		}
		f.subject, f.userinfo, f.preferredUsername, f.userinfoUsername = subject, subject, account, account
		if status := f.callback(t, f.start(t)); status != http.StatusFound {
			t.Fatalf("first binding %d: %d", i, status)
		}
		var mapping IdentityMapping
		if err := f.app.DB.First(&mapping, "employee_id = ?", employeeID).Error; err != nil || mapping.SubjectKey != IdentityKey(f.app.Config.Issuer, subject) {
			t.Fatalf("binding %d: %v", i, err)
		}
		response, err := f.browser.Get(f.server.URL + "/api/core/v1/me")
		if err != nil {
			t.Fatal(err)
		}
		var profile map[string]any
		err = json.NewDecoder(response.Body).Decode(&profile)
		response.Body.Close()
		if err != nil || response.StatusCode != 200 || profile["employee_id"] != employeeID || profile["is_superadmin"] != true {
			t.Fatalf("profile %d status %d: %v %v", i, response.StatusCode, profile, err)
		}
		response, err = f.browser.Get(f.server.URL + "/api/core/v1/employees")
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != 200 {
			t.Fatalf("admin access %d: %d", i, response.StatusCode)
		}
		f.preferredUsername, f.userinfoUsername = "", ""
		if status := f.callback(t, f.start(t)); status != http.StatusFound {
			t.Fatalf("existing binding %d: %d", i, status)
		}
	}
	const ordinary = "synthetic-ordinary"
	if err := f.app.DB.Create(&Employee{ID: ordinary, Name: "Synthetic ordinary", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := f.app.registerUACDomainAccount(ordinary, "synthetic-ordinary.example", syntheticOperatorIdentity); err != nil {
		t.Fatal(err)
	}
	f.subject, f.userinfo, f.preferredUsername, f.userinfoUsername = "ordinary-subject", "ordinary-subject", "synthetic-ordinary.example", "synthetic-ordinary.example"
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("ordinary login: %d", status)
	}
	response, err := f.browser.Get(f.server.URL + "/api/core/v1/employees")
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("ordinary management access: %d", response.StatusCode)
	}
	var mappingsBefore int64
	if err := f.app.DB.Model(&IdentityMapping{}).Count(&mappingsBefore).Error; err != nil {
		t.Fatal(err)
	}
	var before int64
	if err := f.app.DB.Model(&Employee{}).Count(&before).Error; err != nil {
		t.Fatal(err)
	}
	f.subject, f.userinfo, f.preferredUsername, f.userinfoUsername = "unknown-subject", "unknown-subject", "synthetic-unknown.example", "synthetic-unknown.example"
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("unknown identity status: %d", status)
	}
	var after int64
	if err := f.app.DB.Model(&Employee{}).Count(&after).Error; err != nil || after != before {
		t.Fatalf("unknown identity created employee: before %d after %d error %v", before, after, err)
	}
	var mappingsAfter int64
	if err := f.app.DB.Model(&IdentityMapping{}).Count(&mappingsAfter).Error; err != nil || mappingsAfter != mappingsBefore {
		t.Fatalf("unknown identity created binding: before %d after %d error %v", mappingsBefore, mappingsAfter, err)
	}

}
