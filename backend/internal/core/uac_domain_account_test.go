package core

import (
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"testing"

	"gorm.io/gorm"
)

const syntheticOperatorIdentity = "windows-sid:S-1-5-21-1-2-3-1100"

func syntheticDomainAccountConfig(c Config, vault *MemoryVault, actorID string) Config {
	c.UACDomainAccountMapping = true
	c.UACDomainAccountActiveKey = "v1"
	c.UACDomainAccountKeyRefs = map[string]string{"v1": "synthetic-uac-key-v1"}
	c.UACDomainAccountOperators = map[string]string{syntheticOperatorIdentity: actorID}
	_ = vault.Put("synthetic-uac-key-v1", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("a", 32))))
	return c
}

func enableDomainAccountFixture(t *testing.T, app *App) {
	t.Helper()
	vault := app.Vault.(*MemoryVault)
	app.Config = syntheticDomainAccountConfig(app.Config, vault, "synthetic-employee")
	var err error
	app.uacDomainAccountKeys, err = loadUACDomainAccountKeys(app.Config, vault)
	if err != nil {
		t.Fatal(err)
	}
}

func TestUACDomainAccountFirstLogin(t *testing.T) {
	f := oidcTestFixture(t)
	app := f.app
	enableDomainAccountFixture(t, app)
	const employeeID = "unbound-employee"
	const account = "synthetic.domain-account"
	if err := app.DB.Create(&Employee{ID: employeeID, Name: "Synthetic", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := app.registerUACDomainAccount(employeeID, account, syntheticOperatorIdentity); err != nil {
		t.Fatal(err)
	}

	f.subject, f.userinfo = "unbound-verified-sub", "unbound-verified-sub"
	f.userinfoUsername = account
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("unsigned profile alone returned %d", status)
	}
	f.preferredUsername = account
	f.userinfoUsername = "other-domain-account"
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("inconsistent claims returned %d", status)
	}

	f.userinfoUsername = account
	app.Config.UACDomainAccountMapping = false
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("disabled auto-binding returned %d", status)
	}

	app.Config.UACDomainAccountMapping = true
	f.preferredUsername, f.userinfoUsername = "Synthetic.domain-account", "Synthetic.domain-account"
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("case mismatch returned %d", status)
	}
	f.preferredUsername, f.userinfoUsername = account, account
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("first login returned %d", status)
	}

	var row IdentityMapping
	if err := app.DB.First(&row, "employee_id = ?", employeeID).Error; err != nil ||
		row.SubjectKey != IdentityKey(app.Config.Issuer, f.subject) {
		t.Fatalf("verified subject was not bound: %v", err)
	}
	response, err := f.browser.Get(f.server.URL + "/api/core/v1/me")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("bound employee session returned %d", response.StatusCode)
	}

	f.preferredUsername, f.userinfoUsername = "", ""
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("existing subject binding returned %d after claim removal", status)
	}
	f.subject, f.userinfo = "different-verified-sub", "different-verified-sub"
	f.preferredUsername, f.userinfoUsername = account, account
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("attempt to rebind employee returned %d", status)
	}
	var mappings, events int64
	if err := app.DB.Model(&IdentityMapping{}).Where("employee_id = ?", employeeID).Count(&mappings).Error; err != nil || mappings != 1 {
		t.Fatalf("unexpected binding count %d: %v", mappings, err)
	}
	if err := app.DB.Model(&AuditEvent{}).Where("action = ? AND actor_id = ?", "identity.mapping.bind_uac_domain_account", employeeID).Count(&events).Error; err != nil || events != 1 {
		t.Fatalf("unexpected bind audit count %d: %v", events, err)
	}
}

func TestUACDomainAccountRegistrationAndBinding(t *testing.T) {
	f := oidcTestFixture(t)
	app := f.app
	enableDomainAccountFixture(t, app)
	for _, employee := range []Employee{
		{ID: "first", Name: "First", Status: "ACTIVE", Revision: 1},
		{ID: "second", Name: "Second", Status: "ACTIVE", Revision: 1},
		{ID: "disabled", Name: "Disabled", Status: "INACTIVE", Revision: 1},
	} {
		if err := app.DB.Create(&employee).Error; err != nil {
			t.Fatal(err)
		}
	}
	const account = "synthetic.account"
	if _, err := app.registerUACDomainAccount("first", account, "synthetic-employee"); err == nil || err.Error() != "PERMISSION_DENIED" {
		t.Fatalf("unapproved OS identity was accepted: %v", err)
	}
	if _, err := app.RegisterUACDomainAccount("first", account); err == nil || err.Error() != "HA_CONFIGURATION_REQUIRED" {
		t.Fatalf("public command accepted an unpinned operator list: %v", err)
	}
	for range 2 {
		if _, err := app.registerUACDomainAccount("first", account, syntheticOperatorIdentity); err != nil {
			t.Fatal(err)
		}
	}
	var event AuditEvent
	if err := app.DB.Where("action = ?", "identity.domain_account.register").First(&event).Error; err != nil ||
		event.ActorID != "synthetic-employee" || event.Details["operator_identity"] != syntheticOperatorIdentity ||
		event.Details["employee_id"] != "first" {
		t.Fatalf("registration not attributed to its operator: %v", err)
	}
	var entry UACDomainAccount
	if err := app.DB.First(&entry, "employee_id = ?", "first").Error; err != nil || entry.KeyVersion != "v1" ||
		entry.AccountKey == digest([]string{app.Config.Issuer, app.Config.ClientID, account}) || entry.AccountKey == account {
		t.Fatalf("registration did not store a versioned keyed digest: %v", err)
	}
	for _, attempt := range []struct{ employee, account, code string }{
		{"first", "other-account", "REVISION_CONFLICT"},
		{"second", account, "REVISION_CONFLICT"},
		{"synthetic-employee", "another-account", "REVISION_CONFLICT"},
		{"disabled", "disabled-account", "EMPLOYEE_DISABLED"},
		{"missing", "missing-account", "RESOURCE_NOT_FOUND"},
		{"second", " leading-space", "VALIDATION_ERROR"},
	} {
		var api *APIError
		if _, err := app.registerUACDomainAccount(attempt.employee, attempt.account, syntheticOperatorIdentity); !errors.As(err, &api) || api.Code != attempt.code {
			t.Fatalf("registration wanted %s, got %v", attempt.code, err)
		}
	}
	if err := app.DB.Model(&Employee{}).Where("id = ?", "synthetic-employee").Update("status", "INACTIVE").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := app.registerUACDomainAccount("second", "new-account", syntheticOperatorIdentity); err == nil || err.Error() != "PERMISSION_DENIED" {
		t.Fatalf("disabled operator was allowed to register: %v", err)
	}
	if err := app.DB.Model(&Employee{}).Where("id = ?", "first").Update("status", "INACTIVE").Error; err != nil {
		t.Fatal(err)
	}
	f.subject, f.userinfo = "disabled-synthetic-sub", "disabled-synthetic-sub"
	f.preferredUsername, f.userinfoUsername = account, account
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("disabled employee returned %d", status)
	}
}

func TestUACDomainAccountRevocationAndCorrection(t *testing.T) {
	f := oidcTestFixture(t)
	a := f.app
	enableDomainAccountFixture(t, a)
	for _, id := range []string{"correction-target", "other-employee"} {
		if err := a.DB.Create(&Employee{ID: id, Name: "Synthetic", Status: "ACTIVE", Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	const target = "correction-target"
	const wrong = "incorrect.domain"
	const corrected = "correct.domain"
	const reason = "INCORRECT_ACCOUNT"
	first, err := a.registerUACDomainAccount(target, wrong, syntheticOperatorIdentity)
	if err != nil || len(first) != 32 {
		t.Fatalf("register: %q %v", first, err)
	}
	if again, err := a.registerUACDomainAccount(target, wrong, syntheticOperatorIdentity); err != nil || again != first {
		t.Fatalf("registration retry changed version: %q %v", again, err)
	}
	if err := a.RevokeUACDomainAccount(target, first, reason); err == nil || err.Error() != "HA_CONFIGURATION_REQUIRED" {
		t.Fatalf("revoke without enrolled HA config: %v", err)
	}
	if err := a.revokeUACDomainAccount(target, first, reason, "unapproved"); err == nil || err.Error() != "PERMISSION_DENIED" {
		t.Fatalf("revoke by unapproved operator: %v", err)
	}
	if err := a.revokeUACDomainAccount(target, first, "unstructured reason", syntheticOperatorIdentity); err == nil || err.Error() != "VALIDATION_ERROR" {
		t.Fatalf("unstructured reason accepted: %v", err)
	}

	const revokeAction = "identity.domain_account.revoke"
	auditFailure := errors.New("synthetic audit insert failure")
	if err := a.DB.Callback().Create().Before("gorm:create").Register("test:fail_revocation_audit", func(tx *gorm.DB) {
		if event, ok := tx.Statement.Dest.(*AuditEvent); ok && event.Action == revokeAction {
			_ = tx.AddError(auditFailure)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := a.revokeUACDomainAccount(target, first, reason, syntheticOperatorIdentity); !errors.Is(err, auditFailure) {
		t.Fatalf("audit failure was swallowed: %v", err)
	}
	if err := a.DB.Callback().Create().Remove("test:fail_revocation_audit"); err != nil {
		t.Fatal(err)
	}
	if retry, err := a.registerUACDomainAccount(target, wrong, syntheticOperatorIdentity); err != nil || retry != first {
		t.Fatalf("audit failure did not roll back: %q %v", retry, err)
	}
	if err := a.revokeUACDomainAccount(target, first, reason, syntheticOperatorIdentity); err != nil {
		t.Fatal(err)
	}
	var event AuditEvent
	if err := a.DB.First(&event, "action = ?", revokeAction).Error; err != nil || event.ActorID != "synthetic-employee" ||
		event.Details["employee_id"] != target || event.Details["registration_id"] != first || event.Details["key_version"] != "v1" ||
		event.Details["reason"] != reason || event.Details["operator_identity"] != syntheticOperatorIdentity || len(event.Details) != 5 {
		t.Fatalf("revocation audit missing or unexpected: %v", err)
	}

	f.subject, f.userinfo = "subject-for-correction", "subject-for-correction"
	f.preferredUsername, f.userinfoUsername = wrong, wrong
	if status := f.callback(t, f.start(t)); status != http.StatusForbidden {
		t.Fatalf("revoked account returned %d", status)
	}
	second, err := a.registerUACDomainAccount(target, corrected, syntheticOperatorIdentity)
	if err != nil || second == first || len(second) != 32 {
		t.Fatalf("corrected registration: %q %v", second, err)
	}
	if err := a.revokeUACDomainAccount(target, first, reason, syntheticOperatorIdentity); err == nil || err.Error() != "REVISION_CONFLICT" {
		t.Fatalf("stale command revoked a new registration: %v", err)
	}
	if _, err := a.registerUACDomainAccount("other-employee", corrected, syntheticOperatorIdentity); err == nil || err.Error() != "REVISION_CONFLICT" {
		t.Fatalf("correction lost uniqueness: %v", err)
	}
	if _, err := a.registerUACDomainAccount("other-employee", wrong, syntheticOperatorIdentity); err != nil {
		t.Fatalf("revocation did not release reservation: %v", err)
	}
	f.preferredUsername, f.userinfoUsername = corrected, corrected
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("corrected account returned %d", status)
	}
	if err := a.revokeUACDomainAccount(target, second, reason, syntheticOperatorIdentity); err == nil || err.Error() != "REVISION_CONFLICT" {
		t.Fatalf("bound identity could be revoked: %v", err)
	}
	var binding IdentityMapping
	if err := a.DB.First(&binding, "employee_id = ?", target).Error; err != nil || binding.SubjectKey != IdentityKey(a.Config.Issuer, f.subject) {
		t.Fatalf("identity changed after rejected revocation: %v", err)
	}
}

func TestUACDomainAccountHMACVector(t *testing.T) {
	app := &App{
		Config:               Config{Issuer: "https://synthetic.example", ClientID: "synthetic-app"},
		uacDomainAccountKeys: map[string][]byte{"v1": []byte(strings.Repeat("a", 32))},
	}
	const want = "47c563536fe7d1353f403f39fa500b11a4487e6b40127a94b5b62aa31b129946"
	if got := app.uacDomainAccountKey("v1", "synthetic.account"); got != want {
		t.Fatalf("unexpected versioned HMAC: %s", got)
	}
}

func TestUACDomainAccountMigrationFromReceiptSchema(t *testing.T) {
	db := testApp(t).DB
	verifyUACDomainAccountUpgrade(t, db)
	config := testApp(t).Config
	config.Issuer, config.ClientID, config.RedirectURI = "https://synthetic.example", "synthetic-app", "https://localhost/api/core/v1/auth/callback"
	vault := &MemoryVault{}
	config = syntheticDomainAccountConfig(config, vault, "admin")
	dropAuditDashboardSchema(t, db)
	if _, err := NewApp(config, db, vault, nil); err != nil {
		t.Fatalf("non-HA UAC should work on its own schema before audit migration: %v", err)
	}
	if err := db.Delete(&SchemaMigration{}, "version = ?", uacDomainAccountSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(config, db, vault, nil); err == nil {
		t.Fatal("mapping enabled with an unregistered schema")
	}
	if err := db.Create(&SchemaMigration{Version: uacDomainAccountSchemaVersion, AppliedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropIndex(&UACDomainAccount{}, uacDomainAccountUniqueIndex); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err == nil {
		t.Fatal("missing unique index was accepted")
	}
	if err := db.Delete(&SchemaMigration{}, "version = ?", uacDomainAccountSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err == nil || err.Error() != "MIGRATION_PARTIAL_REQUIRES_REVIEW" {
		t.Fatalf("partial migration was accepted: %v", err)
	}
}

func verifyUACDomainAccountUpgrade(t *testing.T, db *gorm.DB) {
	t.Helper()
	dropAuditDashboardSchema(t, db)
	if err := db.Migrator().DropTable(&UACDomainAccount{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&SchemaMigration{}, "version = ?", uacDomainAccountSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	old := IdentityMapping{ID: "existing", EmployeeID: "existing-employee", SubjectKey: IdentityKey("https://synthetic.example", "existing-sub"), Revision: 1}
	if err := db.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := Migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	var existing IdentityMapping
	if err := db.First(&existing, "id = ?", old.ID).Error; err != nil || existing != old {
		t.Fatalf("existing mapping changed: %v", err)
	}
	if err := checkHASchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&IdentityMapping{}, "id = ?", old.ID).Error; err != nil {
		t.Fatal(err)
	}
}
