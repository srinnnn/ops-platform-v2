package core

import "strings"

// Existing archives retain their original employee-only lineage and file limit.
const exportPriceApp = "p3-export-price-adjustment"
const exportPriceFileScope = "export.employee.price.file."

// Released Core images already enforce employee ownership on this lineage prefix.
const exportPriceLineage = couponTaskFileLineage + "export-p3-"
const exportPriceFileLimit = 20 << 20

func isExportEmployeeArchive(access serviceArchiveAccess) bool {
	s := access.scope
	return ((s.ModuleID == "P3" && s.ApplicationID == exportPriceApp) || (s.ModuleID == "P4" && s.ApplicationID == reviewProfiles["export"].ApplicationID)) && s.BrandID == reviewProfiles["export"].BrandID &&
		access.principal.Kind == "employee" && strings.HasPrefix(access.receiptScope, exportPriceFileScope)
}

func (a *App) archiveFileLimit(access serviceArchiveAccess) int64 {
	if isExportEmployeeArchive(access) {
		return exportPriceFileLimit
	}
	return a.Config.MaxFileBytes
}
