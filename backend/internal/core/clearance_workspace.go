package core

const clearanceWorkspaceApplication = "p3-anf-hco-clearance-config"

func (s TaskWorkspaceScope) validClearanceWorkspace() bool {
	return s.ModuleID == "P3" && s.ApplicationID == clearanceWorkspaceApplication &&
		(s.BrandID == anfToolkitBrand || s.BrandID == hcoToolkitBrand) && s.Report == ""
}
