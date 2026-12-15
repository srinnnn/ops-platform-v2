package core

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"testing"
)

func TestSuperadminUACEnrollmentThroughLogin(t *testing.T) {
	f := oidcTestFixture(t)
	enableDomainAccountFixture(t, f.app)
	if err := f.app.DB.Model(&Employee{}).Where("id = ?", "synthetic-employee").Update("superadmin", true).Error; err != nil {
		t.Fatal(err)
	}
	if f.callback(t, f.start(t)) != http.StatusFound {
		t.Fatal("admin login failed")
	}
	admin := f.browser
	origin, err := url.Parse(f.server.URL)
	if err != nil {
		t.Fatal(err)
	}
	call := func(client *http.Client, method, path, body string, csrf bool, status int) string {
		t.Helper()
		req, err := http.NewRequest(method, f.server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if method != http.MethodGet {
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Idempotency-Key", newID())
			req.Header.Set("Origin", f.server.URL)
			if csrf {
				for _, c := range client.Jar.Cookies(origin) {
					if c.Name == csrfCookie {
						req.Header.Set("X-CSRF-Token", c.Value)
					}
				}
			}
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		buf, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != status {
			t.Fatalf("%s %s: want %d, got %d %s", method, path, status, resp.StatusCode, buf)
		}
		return string(buf)
	}
	const employees = "/api/core/v1/employees"
	var employee Employee
	if err := json.Unmarshal([]byte(call(admin, "POST", employees, `{"name":"Fixture Person"}`, true, 201)), &employee); err != nil || employee.ID == "" {
		t.Fatal("expected employee", err)
	}
	path := employees + "/" + employee.ID
	state := func(want, uacID, workID string) {
		t.Helper()
		var got struct {
			ID     string `json:"employee_id"`
			Status string `json:"status"`
			UACID  string `json:"uac_id"`
			WorkID string `json:"work_id"`
		}
		text := call(admin, "GET", path+"/uac-registration", "", false, 200)
		if err := json.Unmarshal([]byte(text), &got); err != nil || got.ID != employee.ID || got.Status != want || got.UACID != uacID || got.WorkID != workID {
			t.Fatalf("unexpected registration status %s", text)
		}
	}
	state("UNREGISTERED", "", "")
	const register = `{"uac_login":"jm000123","expected_revision":1,"reason":"Fixture registration"}`
	call(admin, "PATCH", path, register, false, 403)
	for _, invalid := range []string{`""`, "null", `"JM000123"`} {
		call(admin, "PATCH", path, fmt.Sprintf(`{"uac_login":%s,"expected_revision":1,"reason":"Fixture validation"}`, invalid), true, 422)
	}
	state("UNREGISTERED", "", "")
	call(admin, "PATCH", path, register, true, 200)
	state("PENDING", "", "jm000123")
	var current Employee
	if err := f.app.DB.First(&current, "id = ?", employee.ID).Error; err != nil {
		t.Fatal(err)
	}
	call(admin, "PATCH", path, fmt.Sprintf(`{"name":"Attempted rename","uac_login":"another.person","expected_revision":%d,"reason":"Fixture change"}`, current.Revision), true, 409)
	if err := f.app.DB.First(&current, "id = ?", employee.ID).Error; err != nil || current.Name != employee.Name || current.Revision != employee.Revision {
		t.Fatalf("registration changed employee data after conflict: %+v, %v", current, err)
	}
	call(admin, "POST", employees, `{"name":"Rolled back","uac_login":"jm000123"}`, true, 409)
	var count int64
	if err := f.app.DB.Model(&Employee{}).Where("name = ?", "Rolled back").Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("partial create: %d %v", count, err)
	}
	const other = `{"name":"Second","uac_login":"fixture.pinyin"}`
	var second Employee
	text := call(admin, "POST", employees, other, true, 201)
	if err := json.Unmarshal([]byte(text), &second); err != nil || strings.Contains(text, "fixture.pinyin") {
		t.Fatal("create response exposed a login")
	}
	if !strings.Contains(call(admin, "GET", employees+"/"+second.ID+"/uac-registration", "", false, 200), `"work_id":"fixture.pinyin"`) {
		t.Fatal("missing manually entered work ID")
	}
	// Change only the fixture browser and issuer response. Keep the administrator's cookie jar separate.
	user := *admin
	user.Jar, err = cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	f.browser = &user
	f.subject, f.userinfo = "verified-new-employee", "verified-new-employee"
	f.preferredUsername, f.userinfoUsername = "unregistered.login", "unregistered.login"
	if status := f.callback(t, f.start(t)); status != 403 {
		t.Fatalf("unknown account: %d", status)
	}
	f.preferredUsername, f.userinfoUsername = "jm000123", "jm000123"
	if status := f.callback(t, f.start(t)); status != 302 {
		t.Fatalf("registered account: %d", status)
	}
	state("BOUND", f.subject, "jm000123")
	var login AuditEvent
	if err := f.app.DB.Where("actor_id = ? AND action = ?", employee.ID, "identity.login.success").First(&login).Error; err != nil || login.Details["match_method"] != "preferred_username" {
		t.Fatalf("first login audit %v %v", login.Details, err)
	}
	me := call(&user, "GET", "/api/core/v1/me", "", false, 200)
	if !strings.Contains(me, employee.ID) {
		t.Fatal("callback did not identify the enrolled employee")
	}
	for _, body := range []string{me, call(admin, "GET", employees, "", false, 200), fmt.Sprint(login.Details)} {
		if strings.Contains(body, f.subject) || strings.Contains(body, "jm000123") || strings.Contains(body, "fixture.pinyin") {
			t.Fatal("login IDs leaked outside the admin registration endpoint")
		}
	}
	call(&user, "GET", path+"/uac-registration", "", false, 403)
	call(&user, "POST", employees, other, true, 403)
	call(&user, "PATCH", path, register, true, 403)
}

func TestEmployeeLoginWithOperationReceipts(t *testing.T) {
	app := appWithReceipts(t, testApp(t))
	enableDomainAccountFixture(t, app)
	const path = "/api/core/v1/employees"
	const body = `{"name":"Receipt fixture","uac_login":"fixture.receipt"}`
	created := receiptHTTP(app, "POST", path, "admin", testReceiptID, testReceiptKey, body)
	requireReceiptHTTP(t, created, 201, "employee_id")
	if strings.Contains(created.Body.String(), "fixture.receipt") {
		t.Fatal("create response contains the UAC login")
	}
	requireReceiptHTTP(t, receiptHTTP(app, "POST", path, "admin", testReceiptID, testReceiptKey, body), 200, "COMMITTED")
	requireReceiptHTTP(t, receiptHTTP(app, "POST", path, "admin", testReceiptID, testReceiptKey, strings.Replace(body, "fixture.receipt", "fixture.other", 1)), 409, "OPERATION_ID_CONFLICT")
	requireReceiptHTTP(t, receiptHTTP(app, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "OBJECT_READBACK_VERIFIED")

	const patch = `{"uac_login":"fixture.second","reason":"first login","expected_revision":1}`
	requireReceiptHTTP(t, receiptHTTP(app, "PATCH", path+"/user", "admin", testReceiptID2, testReceiptKey2, patch), 200, "user")
	requireReceiptHTTP(t, receiptHTTP(app, "PATCH", path+"/user", "admin", testReceiptID2, testReceiptKey2, patch), 200, "COMMITTED")
	requireReceiptHTTP(t, receiptHTTP(app, "GET", path+"/user/uac-registration", "admin", "", "", ""), 200, "PENDING")
	var events []AuditEvent
	if err := app.DB.Where("action = ?", "identity.domain_account.register").Find(&events).Error; err != nil || len(events) != 2 {
		t.Fatalf("expected two registration audit events: %d %v", len(events), err)
	}
	for _, ev := range events {
		detail, err := json.Marshal(ev.Details)
		if err != nil || ev.ActorID != "admin" || strings.Contains(string(detail), "fixture.") {
			t.Fatal("registration audit contains a login name or has an incorrect actor")
		}
	}
}
