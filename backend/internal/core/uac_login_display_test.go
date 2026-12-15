package core

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func TestUACDisplayLegacyBindingsAndOptionalClaims(t *testing.T) {
	f := oidcTestFixture(t)
	a := f.app
	const employeeID = "synthetic-employee"
	check := func(subject, work string) {
		t.Helper()
		got, err := a.adminLoginRegistration(a.DB, employeeID)
		if err != nil || got["status"] != "BOUND" || got["uac_id"] != subject || got["work_id"] != work {
			t.Fatalf("unexpected bound display: %v %v", got, err)
		}
	}
	login := func(token, profile string) {
		t.Helper()
		f.preferredUsername, f.userinfoUsername = token, profile
		if status := f.callback(t, f.start(t)); status != http.StatusFound {
			t.Fatalf("existing subject rejected: %d", status)
		}
	}
	login("ignored", "ignored")
	check("", "")
	enableDomainAccountFixture(t, a)
	check("", "")
	login("", "unsigned")
	check(f.subject, "")
	login("verified.pinyin", "")
	check(f.subject, "verified.pinyin")
	login("other", "inconsistent")
	check(f.subject, "verified.pinyin")
	login("", "")
	check(f.subject, "verified.pinyin")
	login("jm00999", "jm00999")
	check(f.subject, "jm00999")
}

func TestUACDisplayEncryptedAndBoundToContext(t *testing.T) {
	f := oidcTestFixture(t)
	a := f.app
	enableDomainAccountFixture(t, a)
	const employeeID = "synthetic-employee"
	const workID = "fixture.pinyin"
	f.preferredUsername = workID
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("callback failed: %d", status)
	}
	var row HASecret
	if err := a.DB.First(&row, "ref = ?", loginDisplayRef(employeeID)).Error; err != nil {
		t.Fatal(err)
	}
	if haSecretRef.MatchString(row.Ref) || strings.Contains(row.Ciphertext, f.subject) || strings.Contains(row.Ciphertext, workID) {
		t.Fatal("invalid storage for login identifiers")
	}
	a.uacDomainAccountKeys["v2"] = []byte(strings.Repeat("b", 32))
	a.Config.UACDomainAccountActiveKey = "v2"
	if got, err := a.openLoginDisplay(employeeID, row.Ciphertext); err != nil || got.WorkID != workID || got.UACID != f.subject {
		t.Fatal("old display version was not readable", err)
	}
	reject := func(id, cipher string) {
		t.Helper()
		if got, err := a.openLoginDisplay(id, cipher); err == nil || got != (loginDisplay{}) {
			t.Fatal("untrusted ciphertext accepted")
		}
	}
	reject("another-employee", row.Ciphertext)
	reject(employeeID, "v2:"+strings.TrimPrefix(row.Ciphertext, "v1:"))
	reject(employeeID, "missing:"+strings.TrimPrefix(row.Ciphertext, "v1:"))
	reject(employeeID, "v1:AQ==")
	a.Config.ClientID += "-changed"
	reject(employeeID, row.Ciphertext)
	a.Config.ClientID = strings.TrimSuffix(a.Config.ClientID, "-changed")
	a.Config.Issuer += "/other"
	reject(employeeID, row.Ciphertext)
	a.Config.Issuer = strings.TrimSuffix(a.Config.Issuer, "/other")
	if err := a.DB.Model(&row).Update("ciphertext", "tampered").Error; err != nil {
		t.Fatal(err)
	}
	if got, err := a.adminLoginRegistration(a.DB, employeeID); err == nil || got != nil {
		t.Fatal("corrupt display returned as trusted data")
	}
	if status := f.callback(t, f.start(t)); status != http.StatusFound {
		t.Fatalf("verified callback failed after display corruption: %d", status)
	}
	if got, err := a.adminLoginRegistration(a.DB, employeeID); err != nil || got["work_id"] != workID || got["uac_id"] != f.subject {
		t.Fatal("verified callback did not restore display", err)
	}
}

func TestUACDisplayLegacyEnrollmentAndRevocation(t *testing.T) {
	f := oidcTestFixture(t)
	a := f.app
	enableDomainAccountFixture(t, a)
	const target = "legacy-employee"
	const workID = "registered.account"
	if err := a.DB.Create(&Employee{ID: target, Name: "Example", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	registration := a.newDomainRegistration(target, workID)
	if err := a.DB.Create(&registration).Error; err != nil {
		t.Fatal(err)
	}
	if got, err := a.adminLoginRegistration(a.DB, target); err != nil || got["status"] != "PENDING" || len(got) != 2 {
		t.Fatal("expected status alone for legacy registration", err)
	}
	version, err := a.registerUACDomainAccount(target, workID, syntheticOperatorIdentity)
	if err != nil || version != registration.RegistrationID {
		t.Fatal("retry changed registration", err)
	}
	if got, err := a.adminLoginRegistration(a.DB, target); err != nil || got["work_id"] != workID || got["uac_id"] != "" {
		t.Fatal("retry did not populate work ID", err)
	}
	if err := a.revokeUACDomainAccount(target, version, "REGISTRATION_WITHDRAWN", syntheticOperatorIdentity); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.First(&HASecret{}, "ref = ?", loginDisplayRef(target)).Error; !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal("display retained after revocation", err)
	}
	if got, err := a.adminLoginRegistration(a.DB, target); err != nil || got["status"] != "UNREGISTERED" || len(got) != 2 {
		t.Fatal("revoked registration still displayed", err)
	}
}
