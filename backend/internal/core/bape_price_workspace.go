package core

import "strings"

// Existing archives retain their original employee-only lineage and file limit.
const bapePriceApp = "p3-bape-price-adjustment"
const bapePriceFileScope = "bape.employee.price.file."

// Released Core images already enforce employee ownership on this lineage prefix.
const bapePriceLineage = rapidoTaskFileLineage + "bape-p3-"
const bapePriceFileLimit = 20 << 20

func isBAPEEmployeeArchive(access serviceArchiveAccess) bool {
	s := access.scope
	return ((s.ModuleID == "P3" && s.ApplicationID == bapePriceApp) || (s.ModuleID == "P4" && s.ApplicationID == bapeToolkitApp)) && s.BrandID == bapeToolkitBrand &&
		access.principal.Kind == "employee" && strings.HasPrefix(access.receiptScope, bapePriceFileScope)
}

func (a *App) archiveFileLimit(access serviceArchiveAccess) int64 {
	if isBAPEEmployeeArchive(access) {
		return bapePriceFileLimit
	}
	return a.Config.MaxFileBytes
}
