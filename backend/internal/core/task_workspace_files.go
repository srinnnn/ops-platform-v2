package core

import (
	"context"
	"net/http"

	"gorm.io/gorm"
)

func (a *App) registerWorkspaceFiles() {
	a.Mux.HandleFunc("PUT /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}", a.workspaceFile(a.putArchive))
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}", a.workspaceFile(a.getArchiveReceipt))
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}/content", a.workspaceFile(a.readArchiveOriginal))
}

func (a *App) workspaceFile(handle func(http.ResponseWriter, *http.Request, serviceArchiveAccess, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		scope, ok := a.authorizedWorkspace(w, r)
		if !ok {
			return
		}
		access, operation, err := a.workspaceArchiveAccess(r, scope)
		if err != nil {
			if r.Method == http.MethodPut {
				w.Header().Set("Connection", "close")
			}
			a.error(w, err)
			return
		}
		handle(w, r, access, operation)
	}
}

func (a *App) workspaceArchiveAccess(r *http.Request, scope workspaceScope) (serviceArchiveAccess, string, error) {
	var access serviceArchiveAccess
	var source string
	switch {
	case scope.module == "P1":
		source = "ops-p1-data"
	case scope.generic && scope.module == "P3":
		source = "ops-p3-config"
	case scope.generic && scope.module == "P4":
		source = "ops-p4-review"
	default:
		return access, "", fail("PERMISSION_DENIED", 403)
	}
	task, operation := r.PathValue("task_id"), r.PathValue("operation_id")
	if !validID(task) || !validID(operation) || r.URL.RawQuery != "" {
		return access, "", fail("VALIDATION_ERROR", 422)
	}
	if a.Config.SharedNASRoot == "" {
		return access, "", fail("FILE_ADAPTER_UNAVAILABLE", 503)
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	row, err := findWorkspace(a.DB.WithContext(ctx), scope, task)
	if err != nil {
		return access, "", err
	}
	employee := row.EmployeeID
	access = serviceArchiveAccess{
		scope: SharedTaskScope{ModuleID: scope.module, BrandID: scope.brand, ApplicationID: scope.app, TaskID: task, Report: scope.report},
		principal: Principal{
			Kind: "service", Subject: scope.service, EmployeeID: employee, SourceApplication: source,
		},
		receiptScope: scope.key("file.workspace-archive", task),
		authorize: func(db *gorm.DB) error {
			// Core derives the employee from the workspace. The worker cannot
			// supply an owner or bypass a binding issued for a different task.
			current, err := findWorkspace(db, scope, task)
			if err != nil {
				return err
			}
			if current.EmployeeID != employee {
				return fail("PERMISSION_DENIED", 403)
			}
			if err := scope.checkBinding(db, current, true); err != nil {
				return err
			}
			if err := scope.authorize(db, employee, "file.upload"); err != nil {
				return err
			}
			return scope.authorize(db, employee, "execute")
		},
	}
	return access, operation, nil
}
