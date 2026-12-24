package core

import (
	"net/http"
	"net/url"
)

// These are the additional Functions consumers of the Shanghai private listener.
// The existing Core handlers still check the employee or workload and task owner.
func additionalCallbackWorkspace(s taskWorkspaceScopeKey) bool {
	switch s {
	case bioreWorkspaceScope,
		taskWorkspaceScopeKey{"P4", anfHcoToolkitApp, anfToolkitBrand},
		taskWorkspaceScopeKey{"P4", anfHcoToolkitApp, hcoToolkitBrand},
		taskWorkspaceScopeKey{"P4", rapidoSITApplication, rapidoSITBrand},
		taskWorkspaceScopeKey{"P4", columbiaSITApplication, columbiaSITBrand},
		taskWorkspaceScopeKey{"P4", ritualsPriceAuditApp, ritualsPriceAuditBrand}:
		return true
	}
	return false
}

func (a *App) businessCallbackPermissions(q url.Values) bool {
	if len(q) != 3 || len(q["module_id"]) != 1 || len(q["brand_id"]) != 1 || len(q["application_id"]) != 1 {
		return false
	}
	s := taskWorkspaceScopeKey{q.Get("module_id"), q.Get("application_id"), q.Get("brand_id")}
	if s.module == "P3" {
		return (s.application == sortCollectApp && (s.brand == anfToolkitBrand || s.brand == hcoToolkitBrand)) ||
			(s.application == "p3-bape-price-adjustment" && s.brand == bapeToolkitBrand)
	}
	_, enabled := a.taskWorkspaceGrants[s]
	return enabled && additionalCallbackWorkspace(s)
}

func (a *App) registerSITBusinessCallbacks(m *http.ServeMux) {
	for scope := range a.taskWorkspaceGrants {
		if !additionalCallbackWorkspace(scope) {
			continue
		}
		tasks := "/api/core/v1/service-task-workspaces/" + scope.module + "/" + scope.application + "/" + scope.brand + "/tasks"
		for _, pattern := range []string{"GET " + tasks, "POST " + tasks, "GET " + tasks + "/{task_id}", "PUT " + tasks + "/{task_id}"} {
			m.Handle(pattern, a)
		}
		if scope.application == ritualsPriceAuditApp {
			m.Handle("GET /api/core/v1/rituals-pdf/{task_id}/{file_id}/content", a)
		}
	}
	// Only the Functions server starts or reads these captures. The collector uses
	// the existing employee-facing Core route for its raw evidence submission.
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		item := "/api/core/v1/p3-sort-collections/" + brand + "/{ticket}"
		if brand == anfToolkitBrand {
			m.Handle("PUT "+item+"/execution", a)
			m.Handle("GET "+item+"/execution", a)
		}
		m.Handle("PUT "+item+"/request", a)
		m.Handle("GET "+item, a)
		m.Handle("POST "+item+"/image-reviews", a)
		m.Handle("GET "+item+"/image-reviews/{record}", a)
		m.Handle("PUT "+item+"/image-reviews/{record}", a)
	}
}
