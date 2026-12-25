package core

import "net/http"

const legacyDailyApp = "p1-legacy-daily-report"

// Preserve authentication errors on the former endpoint without reading or
// creating task pins, even if a current workspace credential is presented.
func (a *App) denyRetiredReportRules(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if _, ok := a.authorizedWorkspace(w, r); ok {
		a.error(w, fail("PERMISSION_DENIED", 403))
	}
}
