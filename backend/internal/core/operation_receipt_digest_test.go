package core

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

const (
	receiptTestOperation = "550e8400-e29b-41d4-a716-44665544A001"
	receiptTestKey       = "550e8400-e29b-41d4-a716-44665544b001"
)

func receiptGrantRequest(body string) *http.Request {
	r := httptest.NewRequest("POST", "/api/core/v1/employees/employee-02/grants", strings.NewReader(body))
	r.Pattern = "POST /api/core/v1/employees/{employee_id}/grants"
	r.SetPathValue("employee_id", "employee-02")
	r.Header.Set("Operation-Id", receiptTestOperation)
	r.Header.Set("Idempotency-Key", receiptTestKey)
	return r
}

func TestReceiptDigestContractVectors(t *testing.T) {
	const inputA = `{"reason":"核验 café 😀","module_id":"P1","expires_at":null,"brand_id":"brand-A","application_id":"app-A","actions":["a.read","z.read"],"expected_revision":9007199254740993}`
	const inputB = `{"actions":["a.read","z.read"],"application_id":"app-A","brand_id":"brand-A","expected_revision":9007199254740993,"expires_at":null,"module_id":"P1","reason":"\u6838\u9a8c caf\u00e9 \ud83d\ude00"}`
	const binding = `["ops-core:receipt:request:v1","actor-01","employee.grant.create",["employee-02","brand-A"],"POST","/api/core/v1/employees/{employee_id}/grants",{"employee_id":"employee-02"},{},{"actions":["a.read","z.read"],"application_id":"app-A","brand_id":"brand-A","expires_at":null,"module_id":"P1","reason":"核验 café 😀"},{"brand_epoch":"7","expected_revision":"9007199254740993"}]`
	for _, raw := range []string{inputA, inputB, strings.Replace(inputA, `"expires_at":null,`, "", 1)} {
		input, err := operationReceiptInput(receiptGrantRequest(raw), "actor-01")
		if err != nil {
			t.Fatal(err)
		}
		if input.RequestHash != "" || input.OldScope != "" {
			t.Fatal("Grant binding was assigned without trusted epoch")
		}
		input.bindBrandEpoch(7)
		if input.OperationID != strings.ToLower(receiptTestOperation) ||
			input.OperationIDHash != "ac8b3613c928870601c53a328d2deccd8876593e2f126a6162bd4629f642a096" ||
			input.IdempotencyKeyHash != "bb219b69f82189615519b2ff06ce592813f2e35145480eeb5994e96387565cf9" {
			t.Fatalf("unexpected operation or key digest: %+v", input)
		}
		wantDigest, wantBinding := "ceb08db7b6062691476b61bcebd408473158c2e72b9136f9fe4e95a654e2e52c", binding
		if !strings.Contains(raw, "expires_at") {
			wantDigest = "0766c6829e053ce66ca4dd33da44ede8721e2be2a6f6949173b9faef930d6e91"
			wantBinding = strings.Replace(binding, `"expires_at":null,`, "", 1)
		}
		if input.RequestHash != wantDigest || string(input.canonicalBinding()) != wantBinding {
			t.Fatalf("binding %s: %s", input.RequestHash, input.canonicalBinding())
		}
		if actual := digest([]any{"employee", "actor-01", input.OldScope, receiptTestKey}); actual != "70aadb557c32539e2a6665fc198d867c1b945665356305ea94b471d58163a7b1" {
			t.Fatalf("legacy digest %s", actual)
		}
		initialKey := input.IdempotencyKeyHash
		input.bindBrandEpoch(8)
		if input.RequestHash == wantDigest || input.IdempotencyKeyHash != initialKey {
			t.Fatal("epoch must change the request binding without changing the stable key")
		}
	}
	const futureDigest = "ac342a4824342242b3806b5a85f54f9b2b3ee8a923f2861575fe00f6e65ff9cb"
	if textHash(strings.Replace(binding, "receipt:request:v1", "receipt:request:v2", 1)) != futureDigest {
		t.Fatal("version-switch vector drifted")
	}
}

func TestReceiptDigestCanonicalCollections(t *testing.T) {
	set := []string{"中", "a", "é", "a"}
	slices.SortFunc(set, func(a, b string) int {
		return strings.Compare(string(appendReceiptJCS(nil, a)), string(appendReceiptJCS(nil, b)))
	})
	set = slices.Compact(set)
	for _, test := range []struct {
		ordered         []string
		canonical, hash string
	}{
		{[]string{"中", "a", "é", "a"}, `{"ordered":["中","a","é","a"],"set":["a","é","中"]}`, "fe819dbfd791e01050965d112b586c6962a6b98e0581eeaaa5ffb0e3d40ede92"},
		{[]string{"a", "中", "é", "a"}, `{"ordered":["a","中","é","a"],"set":["a","é","中"]}`, "e362bd8ccabd6fdeaec65abb09028948f1bca4260d249a99686cb9c9abe3a31d"},
	} {
		canonical := string(appendReceiptJCS(nil, map[string]any{"set": set, "ordered": test.ordered}))
		if canonical != test.canonical || textHash(canonical) != test.hash {
			t.Fatalf("canonical collection drift: %s", canonical)
		}
	}
	jcs := string(appendReceiptJCS(nil, map[string]any{"\uE000": false, "😀": "<&>\u2028\n"}))
	if jcs != "{\"😀\":\"<&>\u2028\\n\",\"\uE000\":false}" {
		t.Fatalf("UTF-16 ordering or escaping drift: %s", jcs)
	}
}

func TestReceiptDigestRejectsAmbiguousInput(t *testing.T) {
	for _, raw := range []string{
		`{"brand_id":"a","brand_id":"b"}`,
		`{"brand_id":"a","\u0062rand_id":"b"}`,
		`{"reason":"\uD800"}`,
		`{"reason":"\uDC00"}`,
		`{"reason":"\uD800\uD800"}`,
		`{"nested":[{"x":null,"x":1}]}`,
		"{\"reason\":\"\xC3(\"}",
		`{}{}`,
	} {
		if strictReceiptJSON([]byte(raw)) {
			t.Errorf("ambiguous JSON accepted: %q", raw)
		}
	}
	for _, raw := range []string{`[]`, `{}`, `{"escaped\/name":"\uD83D\uDE00","array":[1,{},null,[]]}`, "null", " 123 \n", `[{"中":true},{"中":false}]`} {
		if !strictReceiptJSON([]byte(raw)) {
			t.Errorf("valid Unicode JSON rejected: %q", raw)
		}
	}
	for _, test := range []struct {
		name, body, code string
		edit             func(*http.Request)
	}{
		{"missing operation", "{}", "OPERATION_ID_REQUIRED", func(r *http.Request) { r.Header.Del("Operation-Id") }},
		{"duplicate operation", "{}", "INVALID_OPERATION_ID", func(r *http.Request) { r.Header.Add("Operation-Id", receiptTestOperation) }},
		{"invalid operation", "{}", "INVALID_OPERATION_ID", func(r *http.Request) { r.Header.Set("Operation-Id", "not-a-uuid") }},
		{"duplicate key", "{}", "IDEMPOTENCY_KEY_REQUIRED", func(r *http.Request) { r.Header.Add("Idempotency-Key", receiptTestKey) }},
		{"case-fold duplicate", `{"brand_id":"one","BRAND_ID":"two"}`, "VALIDATION_ERROR", func(_ *http.Request) {}},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := receiptGrantRequest(test.body)
			test.edit(r)
			_, err := operationReceiptInput(r, "actor-01")
			var api *APIError
			if !errors.As(err, &api) || api.Code != test.code || api.Status != 422 {
				t.Fatalf("want 422 %s, got %v", test.code, err)
			}
		})
	}
}
