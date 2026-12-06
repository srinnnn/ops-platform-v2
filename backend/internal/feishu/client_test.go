package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func response(body string) *http.Response {
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}
}

func TestSendTextUsesApplicationAndStableDeliveryID(t *testing.T) {
	client, err := NewClient("fixture-app", "fixture-secret")
	if err != nil {
		t.Fatal(err)
	}
	tokens, sends := 0, 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme != "https" || r.URL.Host != "open.feishu.cn" {
			t.Fatalf("unexpected destination %s", r.URL)
		}
		if r.URL.Path == "/open-apis/auth/v3/tenant_access_token/internal" {
			tokens++
			var body map[string]string
			if json.NewDecoder(r.Body).Decode(&body) != nil || body["app_id"] != "fixture-app" || body["app_secret"] != "fixture-secret" {
				t.Fatal("wrong application credentials")
			}
			return response(`{"code":0,"tenant_access_token":"fixture-token","expire":7200}`), nil
		}
		sends++
		if r.Method != "POST" || r.URL.Path != "/open-apis/im/v1/messages" || r.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Fatal("wrong authenticated request")
		}
		wantType, wantRecipient, wantID := "open_id", "ou_fixture", "delivery-person"
		if sends == 2 {
			wantType, wantRecipient, wantID = "chat_id", "oc_fixture", "delivery-group"
		}
		var body map[string]string
		if json.NewDecoder(r.Body).Decode(&body) != nil || body["uuid"] != wantID || body["receive_id"] != wantRecipient || body["msg_type"] != "text" || body["content"] != `{"text":"任务需要确认"}` || r.URL.Query().Get("receive_id_type") != wantType {
			t.Fatal("wrong message mapping")
		}
		return response(`{"code":0,"data":{"message_id":"om_fixture"}}`), nil
	})
	for _, recipient := range []Recipient{{Kind: Person, ID: "ou_fixture"}, {Kind: Group, ID: "oc_fixture"}} {
		result := client.SendText(context.Background(), "delivery-"+string(recipient.Kind), recipient, "任务需要确认")
		if result.Status != Accepted || result.MessageID != "om_fixture" {
			t.Fatalf("unexpected receipt %+v", result)
		}
	}
	if tokens != 1 || sends != 2 {
		t.Fatal("token reuse or send count incorrect")
	}
}

func TestAmbiguousSendIsUnknownAndNeverRetried(t *testing.T) {
	for _, body := range []string{"", `{"code":0}`, `{"code":0,"code":1,"data":{"message_id":"om_fixture"}}`, `{"code":0,"data":{"message_id":"om_a","message_id":"om_b"}}`, `{"code":0,"data":{"message_id":"om_fixture"}} trailing`} {
		t.Run(body, func(t *testing.T) {
			client, _ := NewClient("fixture-app", "fixture-secret")
			calls := 0
			client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				if strings.Contains(r.URL.Path, "tenant_access_token") {
					return response(`{"code":0,"tenant_access_token":"fixture-token","expire":7200}`), nil
				}
				calls++
				return response(body), nil
			})
			if result := client.SendText(context.Background(), "delivery-123", Recipient{Kind: Person, ID: "ou_fixture"}, "提醒"); result.Status != Unknown || calls != 1 {
				t.Fatalf("unexpected receipt %+v calls=%d", result, calls)
			}
		})
	}
}

func TestTokenFailureDoesNotAttemptMessage(t *testing.T) {
	client, _ := NewClient("fixture-app", "fixture-secret")
	calls := 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return nil, errors.New("synthetic connection failure")
	})
	result := client.SendText(context.Background(), "delivery-123", Recipient{Kind: Group, ID: "oc_fixture"}, "提醒")
	if result.Status != NotSent || calls != 1 {
		t.Fatalf("unexpected result %+v calls=%d", result, calls)
	}
}

func TestInvalidRecipientNeverContactsFeishu(t *testing.T) {
	client, _ := NewClient("fixture-app", "fixture-secret")
	client.http.Transport = transportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("invalid input contacted network")
		return nil, nil
	})
	for _, recipient := range []Recipient{{Kind: Person, ID: "oc_group"}, {Kind: Group, ID: "ou_person"}, {Kind: "other", ID: "ou_person"}} {
		if result := client.SendText(context.Background(), "delivery-123", recipient, "提醒"); result.Status != NotSent {
			t.Fatal(result)
		}
	}
}

func TestLostMessageResponseIsUnknownWithoutRetry(t *testing.T) {
	client, _ := NewClient("fixture-app", "fixture-secret")
	calls := 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.Contains(r.URL.Path, "tenant_access_token") {
			return response(`{"code":0,"tenant_access_token":"fixture-token","expire":7200}`), nil
		}
		calls++
		return nil, errors.New("synthetic lost response")
	})
	result := client.SendText(context.Background(), "delivery-123", Recipient{Kind: Person, ID: "ou_fixture"}, "提醒")
	if result.Status != Unknown || calls != 1 {
		t.Fatalf("unexpected result %+v calls=%d", result, calls)
	}
}

func TestExpiredTokenAndConcurrentAcquisition(t *testing.T) {
	client, _ := NewClient("fixture-app", "fixture-secret")
	client.token, client.expiresAt = "expired-fixture", time.Now().Add(-time.Minute)
	tokens := 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		if strings.Contains(r.URL.Path, "tenant_access_token") {
			tokens++
			return response(`{"code":0,"tenant_access_token":"fixture-token","expire":7200}`), nil
		}
		if r.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Error("expired token used")
		}
		return response(`{"code":0,"data":{"message_id":"om_fixture"}}`), nil
	})
	var group sync.WaitGroup
	for i := 0; i < 8; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if result := client.SendText(context.Background(), "same-persisted-event", Recipient{Kind: Person, ID: "ou_fixture"}, "提醒"); result.Status != Accepted {
				t.Errorf("unexpected status %s", result.Status)
			}
		}()
	}
	group.Wait()
	if tokens != 1 {
		t.Fatal("token acquisition was not shared")
	}
}

func TestRefusedRedirectNeverForwardsApplicationCredentials(t *testing.T) {
	client, _ := NewClient("fixture-app", "fixture-secret")
	calls := 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 307, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{"Location": []string{"https://example.invalid/stolen"}}}, nil
	})
	result := client.SendText(context.Background(), "delivery-123", Recipient{Kind: Person, ID: "ou_fixture"}, "提醒")
	if result.Status != NotSent || calls != 1 {
		t.Fatalf("redirect was followed %+v calls=%d", result, calls)
	}
}

func TestRejectedAndConflictingAcknowledgements(t *testing.T) {
	for _, entry := range []struct {
		body string
		want Status
	}{
		{`{"code":230013}`, Rejected},
		{`{"code":230013,"data":{"message_id":"om_existing"}}`, Unknown},
		{`{"code":999999}`, Unknown},
		{strings.Repeat(" ", 8193), Unknown},
	} {
		client, _ := NewClient("fixture-app", "fixture-secret")
		client.token, client.expiresAt = "fixture-token", time.Now().Add(time.Minute)
		client.http.Transport = transportFunc(func(*http.Request) (*http.Response, error) { return response(entry.body), nil })
		result := client.SendText(context.Background(), "delivery-123", Recipient{Kind: Person, ID: "ou_fixture"}, "提醒")
		if result.Status != entry.want {
			t.Fatalf("unexpected result %+v want %s", result, entry.want)
		}
	}
}
