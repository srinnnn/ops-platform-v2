package core

import (
	"net/http"
	"net/url"
)

// These are the additional Functions consumers of the Shanghai private listener.
// The existing Core handlers still check the employee or workload and task owner.
func additionalCallbackWorkspace(s taskWorkspaceScopeKey) bool {
	if s.brand == "" || s.application == "" {
		return false
	}
	switch s {
	case legacyWorkspaceScope,
		taskWorkspaceScopeKey{"P4", reviewProfiles["primary"].ApplicationID, reviewProfiles["primary"].BrandID},
		taskWorkspaceScopeKey{"P4", reviewProfiles["primary"].ApplicationID, reviewProfiles["partner"].BrandID},
		taskWorkspaceScopeKey{"P4", reviewProfiles["coupon"].ApplicationID, reviewProfiles["coupon"].BrandID},
		taskWorkspaceScopeKey{"P4", reviewProfiles["workbook"].ApplicationID, reviewProfiles["workbook"].BrandID},
		taskWorkspaceScopeKey{"P4", reviewProfiles["document"].ApplicationID, reviewProfiles["document"].BrandID}:
		return true
	}
	return false
}

func (a *App) businessCallbackPermissions(q url.Values) bool {
	if len(q) != 3 || len(q["module_id"]) != 1 || len(q["brand_id"]) != 1 || len(q["application_id"]) != 1 {
		return false
	}
	s := taskWorkspaceScopeKey{q.Get("module_id"), q.Get("application_id"), q.Get("brand_id")}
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
		if scope.application == reviewProfiles["document"].ApplicationID {
			m.Handle("GET /api/core/v1/document-pdf/{task_id}/{file_id}/content", a)
		}
	}
}
