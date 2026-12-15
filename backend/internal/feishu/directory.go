package feishu

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
)

// LookupEmployee never treats a partial page or missing field as a unique match.
// The directory filter's right hand side is a JSON literal inside a string.
func (c *Client) LookupEmployee(ctx context.Context, number string) (string, string) {
	if number == "" || strings.TrimSpace(number) != number {
		return "", "NO_NUMBER"
	}
	token, err := c.accessToken(ctx)
	if err != nil {
		return "", "UNAVAILABLE"
	}
	literal, _ := json.Marshal(number)
	body, _ := json.Marshal(map[string]any{
		"filter":          map[string]any{"conditions": []any{map[string]string{"field": "work_info.job_number", "operator": "eq", "value": string(literal)}}},
		"required_fields": []string{"base_info.employee_id", "base_info.active_status", "base_info.is_resigned", "work_info.job_number", "work_info.staff_status"},
		"page_request":    map[string]int{"page_size": 2},
	})
	req, err := http.NewRequestWithContext(ctx, "POST", "https://open.feishu.cn/open-apis/directory/v1/employees/filter?employee_id_type=open_id", bytes.NewReader(body))
	if err != nil {
		return "", "UNAVAILABLE"
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.http.Do(req)
	if err != nil {
		return "", "UNAVAILABLE"
	}
	defer resp.Body.Close()
	fields, err := readObject(resp.Body)
	var code *int
	if resp.StatusCode == 403 {
		return "", "NO_PERMISSION"
	}
	if err != nil || json.Unmarshal(fields["code"], &code) != nil || code == nil {
		return "", "UNAVAILABLE"
	}
	if *code == 99991672 || *code == 99991679 {
		return "", "NO_PERMISSION"
	}
	if resp.StatusCode != 200 || *code != 0 {
		return "", "UNAVAILABLE"
	}
	var data struct {
		Employees []struct {
			Base struct {
				ID       string `json:"employee_id"`
				Active   *int   `json:"active_status"`
				Resigned *bool  `json:"is_resigned"`
			} `json:"base_info"`
			Work struct {
				Number string `json:"job_number"`
				Status *int   `json:"staff_status"`
			} `json:"work_info"`
		} `json:"employees"`
		Page struct {
			More *bool `json:"has_more"`
		} `json:"page_response"`
		Abnormals []json.RawMessage `json:"abnormals"`
	}
	if json.Unmarshal(fields["data"], &data) != nil {
		return "", "UNAVAILABLE"
	}
	if len(data.Abnormals) > 0 {
		return "", "NO_PERMISSION"
	}
	if data.Page.More == nil || data.Employees == nil {
		return "", "UNAVAILABLE"
	}
	if *data.Page.More || len(data.Employees) > 1 {
		return "", "CONFLICT"
	}
	if len(data.Employees) == 0 {
		return "", "UNBOUND"
	}
	row := data.Employees[0]
	if row.Work.Number == "" || row.Base.Active == nil || row.Base.Resigned == nil || row.Work.Status == nil {
		return "", "NO_PERMISSION"
	}
	if row.Work.Number != number || !recipientPattern.MatchString(row.Base.ID) || !strings.HasPrefix(row.Base.ID, "ou_") {
		return "", "CONFLICT"
	}
	if *row.Base.Active != 2 || *row.Base.Resigned || *row.Work.Status != 1 {
		return "", "DISABLED"
	}
	return row.Base.ID, ""
}
