// Package feishu sends approved notifications through an enterprise application.
// Callers own recipient authorization, durable delivery IDs and delivery state.
package feishu

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

type RecipientKind string

const (
	Person RecipientKind = "person"
	Group  RecipientKind = "group"
)

type Recipient struct {
	Kind RecipientKind
	ID   string
}

type Status string

const (
	// Accepted means Feishu returned a message ID, not that a person read it.
	Accepted Status = "ACCEPTED"
	Rejected Status = "REJECTED"
	Unknown  Status = "UNKNOWN"
	// NotSent means the message endpoint was never called.
	NotSent Status = "NOT_SENT"
)

type Result struct {
	Status    Status
	MessageID string
}

type Client struct {
	appID     string
	appSecret string
	http      http.Client
	mu        sync.Mutex
	token     string
	expiresAt time.Time
}

var deliveryIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,50}$`)
var recipientPattern = regexp.MustCompile(`^o[uc]_[A-Za-z0-9_]{1,128}$`)
var messageIDPattern = regexp.MustCompile(`^om_[A-Za-z0-9_]{1,128}$`)

func NewClient(appID, appSecret string) (*Client, error) {
	if strings.TrimSpace(appID) == "" || strings.TrimSpace(appSecret) == "" {
		return nil, errors.New("Feishu application credentials are required")
	}
	return &Client{appID: appID, appSecret: appSecret, http: http.Client{
		Timeout:       8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// SendText attempts one message submission. Reuse the persisted delivery ID only
// for the same event, recipient and content. UNKNOWN must be reconciled before retry.
func (c *Client) SendText(ctx context.Context, deliveryID string, recipient Recipient, text string) Result {
	if strings.TrimSpace(text) == "" || len(text) > 2048 {
		return Result{Status: NotSent}
	}
	content, _ := json.Marshal(map[string]string{"text": text})
	return c.send(ctx, deliveryID, recipient, "text", content)
}

// Card bodies are plain text. Only Core can construct a navigation action.
func (c *Client) SendCard(ctx context.Context, id string, recipient Recipient, title, text, link string) Result {
	plain := func(s string) any { return map[string]string{"tag": "plain_text", "content": s} }
	elements := []any{map[string]any{"tag": "div", "text": plain(text)}}
	if link != "" {
		elements = append(elements, map[string]any{"tag": "action", "actions": []any{map[string]any{"tag": "button", "type": "primary", "text": plain("登录工作站查看"), "url": link}}})
	}
	content, _ := json.Marshal(map[string]any{"header": map[string]any{"title": plain(title)}, "elements": elements})
	return c.send(ctx, id, recipient, "interactive", content)
}

func (c *Client) send(ctx context.Context, deliveryID string, recipient Recipient, kind string, content []byte) Result {
	receiveType := ""
	switch recipient.Kind {
	case Person:
		if strings.HasPrefix(recipient.ID, "ou_") {
			receiveType = "open_id"
		}
	case Group:
		if strings.HasPrefix(recipient.ID, "oc_") {
			receiveType = "chat_id"
		}
	}
	if receiveType == "" || !recipientPattern.MatchString(recipient.ID) || !deliveryIDPattern.MatchString(deliveryID) {
		return Result{Status: NotSent}
	}
	token, err := c.accessToken(ctx)
	if err != nil {
		return Result{Status: NotSent}
	}

	body, _ := json.Marshal(map[string]string{"receive_id": recipient.ID, "msg_type": kind, "content": string(content), "uuid": deliveryID})
	endpoint := "https://open.feishu.cn/open-apis/im/v1/messages?" + url.Values{"receive_id_type": {receiveType}}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return Result{Status: NotSent}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.http.Do(req)
	if err != nil {
		return Result{Status: Unknown}
	}
	defer resp.Body.Close()
	fields, err := readObject(resp.Body)
	if err != nil {
		return Result{Status: Unknown}
	}
	var code *int
	if json.Unmarshal(fields["code"], &code) != nil || code == nil {
		return Result{Status: Unknown}
	}
	var messageID string
	if raw, present := fields["data"]; present && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		details, err := parseObject(raw)
		if err != nil {
			return Result{Status: Unknown}
		}
		if rawID, present := details["message_id"]; present && json.Unmarshal(rawID, &messageID) != nil {
			return Result{Status: Unknown}
		}
	}
	if resp.StatusCode == http.StatusOK && *code == 0 && messageIDPattern.MatchString(messageID) {
		return Result{Status: Accepted, MessageID: messageID}
	}
	if messageID == "" && (resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
		switch *code {
		case 230002, 230006, 230013, 230025, 230034:
			return Result{Status: Rejected}
		}
	}
	return Result{Status: Unknown}
}

func (c *Client) accessToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token != "" && time.Now().Before(c.expiresAt) {
		return c.token, nil
	}
	started := time.Now()
	body, _ := json.Marshal(map[string]string{"app_id": c.appID, "app_secret": c.appSecret})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", bytes.NewReader(body))
	if err != nil {
		return "", errors.New("Feishu token request unavailable")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return "", errors.New("Feishu token request failed")
	}
	defer resp.Body.Close()
	fields, err := readObject(resp.Body)
	if err != nil {
		return "", errors.New("Feishu token response invalid")
	}
	var code *int
	var token string
	var expire int
	if resp.StatusCode != http.StatusOK || json.Unmarshal(fields["code"], &code) != nil || code == nil || *code != 0 ||
		json.Unmarshal(fields["tenant_access_token"], &token) != nil || strings.TrimSpace(token) == "" || strings.ContainsAny(token, "\r\n") ||
		json.Unmarshal(fields["expire"], &expire) != nil || expire <= 60 || expire > 86400 {
		return "", errors.New("Feishu application token unavailable")
	}
	c.expiresAt = started.Add(time.Duration(expire-60) * time.Second)
	c.token = token
	return token, nil
}

func readObject(reader io.Reader) (map[string]json.RawMessage, error) {
	const limit = 8192
	body, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil || len(body) > limit {
		return nil, errors.New("invalid Feishu response size")
	}
	return parseObject(body)
}

// Duplicate fields make a provider acknowledgement ambiguous.
func parseObject(body []byte) (map[string]json.RawMessage, error) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil, errors.New("invalid Feishu response")
	}
	fields := map[string]json.RawMessage{}
	seen := map[string]bool{}
	for decoder.More() {
		token, err := decoder.Token()
		key, ok := token.(string)
		folded := strings.ToLower(key)
		if err != nil || !ok || seen[folded] {
			return nil, errors.New("ambiguous Feishu response")
		}
		var value json.RawMessage
		if decoder.Decode(&value) != nil {
			return nil, errors.New("invalid Feishu response field")
		}
		seen[folded] = true
		fields[key] = value
	}
	if token, err := decoder.Token(); err != nil || token != json.Delim('}') {
		return nil, errors.New("invalid Feishu response ending")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("invalid Feishu response suffix")
	}
	return fields, nil
}
