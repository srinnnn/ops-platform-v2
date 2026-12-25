package core

import (
	"net/http"
	"strings"
)

// BasePlatformDelivery reports the delivery profile embedded at compile time.
func BasePlatformDelivery() bool { return basePlatformDelivery }

// blocksHistoricalExecution prevents new business work and worker claims in
// the platform-only binary. Existing reports and closure evidence are retained
// so an already running task can still be reconciled without losing history.
func blocksHistoricalExecution(r *http.Request) bool {
	if !basePlatformDelivery {
		return false
	}
	path := r.URL.Path
	if strings.HasPrefix(path, "/api/core/v1/service-task-workspaces/") && strings.HasSuffix(path, "/report-rules") {
		return true
	}
	relative, api := strings.CutPrefix(path, "/api/core/v1/")
	_, suffix, _ := strings.Cut(relative, "/")
	if strings.HasPrefix(path, "/api/core/v1/p3-sort-collections/") || api && strings.HasPrefix(suffix, "workbench-images/") {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			return true
		}
		if strings.HasSuffix(path, "/collection-request") {
			return true
		}
	}
	for _, prefix := range []string{"/p1/", "/api/core/v1/bape/", "/api/core/v1/anf-hco-daily/", "/api/core/v1/brand-toolkits/", "/api/core/v1/application-toolkits/"} {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	if r.Method == http.MethodPost {
		switch path {
		case "/api/core/v1/automation/resources",
			"/api/core/v1/automation/executions",
			"/api/core/v1/automation/my-review-executions",
			"/api/core/v1/automation/my-review-schedules",
			"/api/core/v1/automation/my-review-session-grants",
			"/api/core/v1/automation/review-session-grants/redeem",
			"/api/core/v1/service-credentials",
			"/api/core/v1/service-task-intents":
			return true
		}
		if strings.HasPrefix(path, "/api/core/v1/automation/resources/") && strings.HasSuffix(path, "/claims") {
			return true
		}
		if strings.HasPrefix(path, "/api/core/v1/service-task-workspaces/") && strings.HasSuffix(path, "/tasks") {
			return true
		}
	}
	if r.Method == http.MethodPut {
		if strings.HasPrefix(path, "/api/core/v1/service-task-bindings/") {
			return true
		}
		if strings.HasPrefix(path, "/api/core/v1/service-task-workspaces/") && strings.Contains(path, "/tasks/") && !strings.Contains(path, "/files/") {
			return true
		}
	}
	return false
}
