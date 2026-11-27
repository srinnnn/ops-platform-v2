package core

import (
	"net/http"
	"testing"

	"gorm.io/gorm"
)

func TestEmployeeLoginRegistrationUsesAuthenticatedAdminAndVerifiedCallback(t *testing.T) {
	f := oidcTestFixture(t)
	a := f.app
	enableDomainAccountFixture(t, a)
	admin := Principal{Kind: "employee", EmployeeID: "fixture-registrar"}
	const target = "fixture-enrollee"
	const login = "fixture.login"
	for _, e := range []Employee{
		{ID: admin.EmployeeID, Name: "Registrar", Superadmin: true, Status: "ACTIVE", Revision: 1},
		{ID: target, Name: "Enrollee", Status: "ACTIVE", Revision: 1},
	} {
		if err := a.DB.Create(&e).Error; err != nil {
			t.Fatal(err)
		}
	}
	state := func(want string) {
		t.Helper()
		if got, err := employeeLoginStatus(a.DB, target); err != nil || got != want {
			t.Fatalf("login status = %q, %v; want %q", got, err, want)
		}
	}
	register := func(actor Principal) error {
		return coreTransaction(a.DB, func(tx *gorm.DB) error {
			_, err := a.registerEmployeeLogin(tx, actor, target, login, "Fixture onboarding")
			return err
		})
	}
	state("UNREGISTERED")
	if err := register(Principal{Kind: "employee", EmployeeID: target}); err == nil || err.Error() != "PERMISSION_DENIED" {
		t.Fatalf("ordinary employee registration: %v", err)
	}
	for range 2 {
		if err := register(admin); err != nil {
			t.Fatal(err)
		}
	}
	state("PENDING")
	var audits []AuditEvent
	if err := a.DB.Where("action = ?", "identity.domain_account.register").Find(&audits).Error; err != nil {
		t.Fatal(err)
	}
	if len(audits) != 1 || audits[0].ActorID != admin.EmployeeID ||
		audits[0].Details["operator_identity"] != nil || audits[0].Details["reason"] != "Fixture onboarding" {
		t.Fatal("registration audit did not identify the session administrator exactly once")
	}
	f.subject, f.userinfo = "fixture-verified-sub", "fixture-verified-sub"
	f.preferredUsername, f.userinfoUsername = login, login
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("first login returned %d", status)
	}
	state("BOUND")
	var identity IdentityMapping
	if err := a.DB.Where("employee_id = ?", target).Take(&identity).Error; err != nil ||
		identity.SubjectKey != IdentityKey(a.Config.Issuer, f.subject) {
		t.Fatal("verified subject did not bind to enrolled employee", err)
	}
}
