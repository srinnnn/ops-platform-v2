package core

import (
	"encoding/json"

	"gorm.io/gorm"
)

func (a *App) archiveFileLineage(access serviceArchiveAccess, input serviceArchiveInput) (string, error) {
	s := input.Scope
	if isBAPEEmployeeArchive(access) {
		return bapePriceLineage + newID(), nil
	}
	if access.receiptScope != serviceArchiveScope || s.ModuleID != "P4" {
		return newID(), nil
	}
	registered := a.Config.SharedWorkload != nil && a.Config.SharedWorkload.RapidoCollection != nil &&
		*a.Config.SharedWorkload.RapidoCollection == (ReviewPilotScope{s.BrandID, s.ApplicationID})
	if !registered && s.BrandID == rapidoSITBrand && s.ApplicationID == rapidoSITApplication && s == access.scope {
		workload := a.Config.SharedWorkload
		_, workspace := a.taskWorkspaceGrants[taskWorkspaceScopeKey{s.ModuleID, s.ApplicationID, s.BrandID}]
		if workload != nil && workspace && access.principal.Kind == "service" && access.principal.Subject == workload.ServiceID && validID(access.principal.EmployeeID) {
			for _, pilot := range workload.ReviewPilots {
				registered = registered || pilot == (ReviewPilotScope{s.BrandID, s.ApplicationID})
			}
		}
	}
	if registered {
		if (input.Role != "original" || input.Filename != "rapido-standard.json") &&
			(input.Role != "result" || input.Filename != "rapido-review.json") {
			return "", fail("INVALID_RAPIDO_ARCHIVE_FILE", 422)
		}
		return rapidoTaskFileLineage + newID(), nil
	}
	if s.BrandID == rapidoSITBrand && s.ApplicationID == rapidoSITApplication {
		return "", fail("PERMISSION_DENIED", 403)
	}
	return newID(), nil
}

// Rapido reopens only the exact standard approved for this collection task.
func authorizeRapidoStandard(db *gorm.DB, access serviceArchiveAccess, operation string) error {
	s := access.scope
	scope := workspaceScope{service: access.principal.Subject, module: s.ModuleID, app: s.ApplicationID, brand: s.BrandID}
	var workspace serviceTaskWorkspace
	if err := db.Select("employee_id", "payload").Take(&workspace, "task_key = ?", scope.key("task", s.TaskID)).Error; err != nil {
		return authorizationLookup(err, "ARCHIVE_RECEIPT_NOT_FOUND", 404)
	}
	if workspace.EmployeeID != access.principal.EmployeeID {
		return fail("ARCHIVE_RECEIPT_NOT_FOUND", 404)
	}
	var doc struct {
		Task struct {
			Tool           string
			StandardSHA256 string `json:"standard_sha256"`
		}
		Archive struct {
			Inputs struct {
				State string
				Files []struct {
					ObjectID           string `json:"object_id"`
					OperationID        string `json:"operation_id"`
					FileID             string `json:"file_id"`
					Role, Name, SHA256 string
				}
			}
		}
	}
	if json.Unmarshal([]byte(workspace.Payload), &doc) != nil || doc.Task.Tool != "rapido" || !validSHA256(doc.Task.StandardSHA256) ||
		doc.Archive.Inputs.State != "VERIFIED" || len(doc.Archive.Inputs.Files) != 1 {
		return fail("ARCHIVE_RECEIPT_NOT_FOUND", 404)
	}
	file := doc.Archive.Inputs.Files[0]
	if file.ObjectID != "original" || file.OperationID != operation || !validID(file.FileID) ||
		file.Role != "frozen_plan_source" || file.Name != "rapido-standard.json" || file.SHA256 != doc.Task.StandardSHA256 {
		return fail("ARCHIVE_RECEIPT_NOT_FOUND", 404)
	}
	receipt, err := lookupServiceArchive(db, access, operation)
	if err != nil {
		return err
	}
	if receipt == nil || receipt.Scope != s || receipt.Role != "original" || receipt.Filename != file.Name ||
		receipt.FileID != file.FileID || receipt.SHA256 != file.SHA256 {
		return fail("ARCHIVE_RECEIPT_NOT_FOUND", 404)
	}
	return nil
}
