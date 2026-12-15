package main

import "testing"

func TestNotificationIdentityContractsKeepSelfAndAdminBoundaries(t *testing.T) {
	for _, admin := range []bool{false, true} {
		path, queryCount, maximum := "/api/core/v1/me/task-notification-self", 2, 1
		if admin {
			path, queryCount, maximum = "/api/core/v1/me/task-notification-employees", 3, 20
		}
		t.Run(path, func(t *testing.T) {
			responses := map[string]any{"409": map[string]any{}}
			op := map[string]any{}
			notificationIdentityOperation(op, responses, path, nil)
			params := op["parameters"].([]any)
			if len(params) != queryCount || responses["409"] != nil {
				t.Fatal("identity read query or response boundary changed")
			}
			for _, param := range params {
				field := param.(map[string]any)
				if field["required"] != true || field["in"] != "query" || field["name"] == "kind" {
					t.Fatal("identity query must not permit arbitrary recipient kinds")
				}
			}
			if admin {
				query := params[2].(map[string]any)
				constraint := query["schema"].(map[string]any)
				if query["name"] != "q" || constraint["minLength"] != 2 || constraint["maxLength"] != 40 {
					t.Fatal("admin search bounds lost")
				}
			}
			response := responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
			props := response["properties"].(map[string]any)
			items := props["items"].(map[string]any)
			item := items["items"].(map[string]any)
			fields := item["properties"].(map[string]any)
			if items["maxItems"] != maximum || len(fields) != map[bool]int{true: 4, false: 2}[admin] || admin && (fields["employee_number"] == nil || fields["reason"] == nil) || fields["recipient_id"] == nil || fields["display_name"] == nil || item["additionalProperties"] != false {
				t.Fatal("recipient response exposed extra fields or lost its unique/bounded projection")
			}
			if !admin && props["has_more"].(map[string]any)["const"] != false {
				t.Fatal("self binding must never permit a paginated recipient choice")
			}
		})
	}
}
