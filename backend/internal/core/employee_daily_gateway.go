package core

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const dailyFormLimit int64 = 32 << 20

type dailyOperation struct {
	method, path, action string
	upload               bool
}

var employeeDailyOperations = []dailyOperation{
	{"GET", "/{$}", "view", false},
	{"GET", "/static/tokens.css", "view", false}, {"GET", "/static/daily.css", "view", false}, {"GET", "/static/style.css", "view", false}, {"GET", "/static/daily.js", "view", false},
	{"GET", "/api/daily-capabilities", "view", false}, {"POST", "/api/daily-inputs", "execute", true},
	{"POST", "/api/daily-collections", "execute", true}, {"GET", "/api/daily-collections/{task}", "view", false},
	{"GET", "/api/daily-collections/{task}/employee", "execute", true},
	{"POST", "/api/daily-collections/{task}/begin", "execute", true}, {"POST", "/api/daily-collections/{task}/manifest", "execute", true},
	{"POST", "/api/daily-collections/{task}/files/{slot}", "execute", true}, {"POST", "/api/daily-collections/{task}/complete", "execute", true},
	{"POST", "/api/daily-reports", "execute", true}, {"GET", "/api/daily-reports", "view", false},
	{"GET", "/api/daily-reports/{task}", "view", false},
	{"GET", "/api/daily-reports/{task}/combined/{peer}", "view", false},
	{"GET", "/api/daily-combined-reports", "view", false}, {"POST", "/api/daily-combined-reports", "execute", false},
	{"GET", "/api/daily-combined-reports/{report}", "view", false}, {"PATCH", "/api/daily-combined-reports/{report}/draft", "execute", false},
	{"PATCH", "/api/daily-combined-reports/{report}/sources/{store}", "execute", false},
	{"PATCH", "/api/daily-reports/{task}/draft", "execute", false},
	{"POST", "/api/daily-reports/{task}/resume", "execute", true},
	{"POST", "/api/daily-reports/{task}/result/access-authorizations", "file.download", false},
}

func dailyPermissions(q url.Values) bool {
	for _, b := range []string{anfToolkitBrand, hcoToolkitBrand} {
		if q.Encode() == (url.Values{"brand_id": {b}, "module_id": {"P1"}, "application_id": {anfHcoDailyWorkspaceApp}}).Encode() {
			return true
		}
	}
	return false
}

var dailyReportID = regexp.MustCompile(`^[a-f0-9]{32}$`)
var dailyPhase = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
var dailyPage = regexp.MustCompile(`^[1-9][0-9]{0,8}$`)

// The page accepts an optional report ID to restore its view. The subsequent
// task request still checks the current employee and the workspace owner.
func dailyQuery(path, raw string) (string, error) {
	query, err := url.ParseQuery(raw)
	if err != nil {
		return "", fail("VALIDATION_ERROR", 422)
	}
	switch {
	case path == "/api/daily-combined-reports" && len(query) > 0:
		if _, _, _, _, err := combinedDailyPage(query); err != nil {
			return "", err
		}
	case strings.HasSuffix(path, "/logs"):
		for key, values := range query {
			if len(values) != 1 {
				return "", fail("VALIDATION_ERROR", 422)
			}
			value := values[0]
			valid := false
			switch key {
			case "phase":
				valid = dailyPhase.MatchString(value)
			case "level":
				valid = value == "INFO" || value == "WARNING" || value == "ERROR"
			case "page", "page_size":
				n, err := strconv.Atoi(value)
				valid = err == nil && dailyPage.MatchString(value) && (key != "page_size" || n <= 200)
			}
			if !valid {
				return "", fail("VALIDATION_ERROR", 422)
			}
		}
	case path == "/{$}" && len(query) > 0:
		if len(query) != 1 {
			return "", fail("VALIDATION_ERROR", 422)
		}
		for key, values := range query {
			if (key != "report" && key != "combined_report") || len(values) != 1 || !dailyReportID.MatchString(values[0]) {
				return "", fail("VALIDATION_ERROR", 422)
			}
		}
	case strings.HasSuffix(path, "/result"):
		if len(query) != 1 || len(query["authorization_id"]) != 1 || !validID(query.Get("authorization_id")) {
			return "", fail("VALIDATION_ERROR", 422)
		}
	default:
		if len(query) != 0 {
			return "", fail("VALIDATION_ERROR", 422)
		}
	}
	if len(query) == 0 {
		return "", nil
	}
	return "?" + query.Encode(), nil
}

func (a *App) registerDailyGateway(private *http.ServeMux, client *http.Client, origin string) {
	for _, pattern := range combinedDailyPatterns {
		private.Handle(pattern, a)
	}
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		// The two GET paths intersect at submissions/result in net/http's router.
		// Dispatch the two permitted forms explicitly; "submissions" always denotes a key lookup.
		pair := "GET /p1/" + brand + "/" + anfHcoDailyWorkspaceApp + "/api/daily-reports/{segment}/{value}"
		a.Mux.HandleFunc(pair, func(w http.ResponseWriter, r *http.Request) {
			segment, value := r.PathValue("segment"), r.PathValue("value")
			op := dailyOperation{method: "GET", action: "view"}
			if segment == "submissions" {
				r.SetPathValue("key", value)
			} else if value == "logs" && dailyReportID.MatchString(segment) {
				r.SetPathValue("task", segment)
				op.path = "/logs"
			} else if value == "result" {
				r.SetPathValue("task", segment)
				op.path = "/result"
				op.action = "file.download"
			} else {
				a.error(w, fail("RESOURCE_NOT_FOUND", 404))
				return
			}
			a.employeeDailyRelay(brand, op, client, origin)(w, r)
		})
		private.Handle(pair, a)
		canonical := "/p1/" + brand + "/" + anfHcoDailyWorkspaceApp
		a.Mux.HandleFunc("GET "+canonical, func(w http.ResponseWriter, r *http.Request) {
			suffix, err := dailyQuery("/{$}", r.URL.RawQuery)
			if err != nil {
				a.error(w, err)
				return
			}
			http.Redirect(w, r, canonical+"/"+suffix, http.StatusPermanentRedirect)
		})
		private.Handle("GET "+canonical, a)
		for _, operation := range employeeDailyOperations {
			path := "/p1/" + brand + "/" + anfHcoDailyWorkspaceApp + operation.path
			pattern := operation.method + " " + path
			a.Mux.HandleFunc(pattern, a.employeeDailyRelay(brand, operation, client, origin))
			private.Handle(pattern, a)
			if operation.method == "GET" && (operation.path == "/{$}" || strings.HasPrefix(operation.path, "/static/")) {
				operation.method = "HEAD"
				a.Mux.HandleFunc("HEAD "+path, a.employeeDailyRelay(brand, operation, client, origin))
				private.Handle("HEAD "+path, a)
			}
		}
		bound := "/api/core/v1/service-task-workspaces/P1/" + anfHcoDailyWorkspaceApp + "/" + brand + "/tasks"
		for _, route := range []string{"GET " + bound, "POST " + bound, "GET " + bound + "/{task_id}", "PUT " + bound + "/{task_id}",
			"GET " + bound + "/{task_id}/files/{operation_id}", "PUT " + bound + "/{task_id}/files/{operation_id}", "GET " + bound + "/{task_id}/files/{operation_id}/content"} {
			private.Handle(route, a)
		}
	}
}

func (a *App) dailyAuthority(r *http.Request, brand string, op dailyOperation) error {
	if len(r.CookiesNamed(sessionCookie)) != 1 {
		return fail("UNAUTHENTICATED", 401)
	}
	p, err := (&SessionIdentity{}).Authenticate(a, r)
	if err != nil {
		return err
	}
	db := a.DB.WithContext(r.Context())
	if strings.HasPrefix(op.path, "/api/daily-combined-reports") {
		return combinedDailyGrant(db, p, op.action)
	}
	if err := authorize(db, p, brand, "P1", anfHcoDailyWorkspaceApp, op.action); err != nil {
		return err
	}
	if op.action == "file.download" || op.method == "PATCH" {
		if err := authorize(db, p, brand, "P1", anfHcoDailyWorkspaceApp, "view"); err != nil {
			return err
		}
	}
	if op.upload {
		if err := authorize(db, p, brand, "P1", anfHcoDailyWorkspaceApp, "file.upload"); err != nil {
			return err
		}
	}
	if task := r.PathValue("task"); task != "" {
		if a.Config.SharedWorkload == nil {
			return fail("TASK_WORKSPACE_UNAVAILABLE", 503)
		}
		scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P1", app: anfHcoDailyWorkspaceApp, brand: brand}
		var row serviceTaskWorkspace
		err := db.Select("employee_id").Take(&row, "task_key = ?", scope.key("task", task)).Error
		if err := authorizationLookup(err, "RESOURCE_NOT_FOUND", 404); err != nil {
			return err
		}
		if row.EmployeeID != p.EmployeeID {
			return fail("RESOURCE_NOT_FOUND", 404)
		}
		if peerTask := r.PathValue("peer"); peerTask != "" {
			if !dailyReportID.MatchString(task) || !dailyReportID.MatchString(peerTask) {
				return fail("RESOURCE_NOT_FOUND", 404)
			}
			peerBrand := hcoToolkitBrand
			if brand == hcoToolkitBrand {
				peerBrand = anfToolkitBrand
			}
			if err := authorize(db, p, peerBrand, "P1", anfHcoDailyWorkspaceApp, "view"); err != nil {
				return err
			}
			scope.brand = peerBrand
			var peer serviceTaskWorkspace
			err := db.Select("employee_id").Take(&peer, "task_key = ?", scope.key("task", peerTask)).Error
			if err := authorizationLookup(err, "RESOURCE_NOT_FOUND", 404); err != nil {
				return err
			}
			if peer.EmployeeID != p.EmployeeID {
				return fail("RESOURCE_NOT_FOUND", 404)
			}
		}
	}
	return nil
}

func (a *App) employeeDailyRelay(brand string, op dailyOperation, client *http.Client, origin string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != op.method || r.URL.RawPath != "" {
			a.error(w, fail("RESOURCE_NOT_FOUND", 404))
			return
		}
		for _, k := range []string{"task", "key"} {
			if v := r.PathValue(k); v != "" && !validID(v) {
				a.error(w, fail("RESOURCE_NOT_FOUND", 404))
				return
			}
		}
		suffix, err := dailyQuery(op.path, r.URL.RawQuery)
		if err != nil {
			a.error(w, err)
			return
		}
		if err := a.dailyAuthority(r, brand, op); err != nil {
			a.error(w, err)
			return
		}
		draft := op.method == "PATCH" && strings.HasSuffix(op.path, "/draft")
		link := (op.method == "POST" && op.path == "/api/daily-combined-reports") || (op.method == "PATCH" && strings.Contains(op.path, "/sources/"))
		if r.ContentLength < 0 || len(r.TransferEncoding) != 0 || !op.upload && !draft && !link && r.ContentLength != 0 || r.ContentLength > dailyFormLimit || draft && r.ContentLength > 7<<20 || link && r.ContentLength > 4096 {
			a.error(w, fail("FILE_SIZE_LIMIT", 413))
			return
		}
		var body io.Reader
		if r.ContentLength > 0 {
			body = http.MaxBytesReader(w, r.Body, dailyFormLimit)
		}
		u := origin + r.URL.Path + suffix
		req, err := http.NewRequestWithContext(r.Context(), op.method, u, body)
		if err != nil {
			a.error(w, fail("DAILY_SERVICE_UNAVAILABLE", 503))
			return
		}
		req.ContentLength = r.ContentLength
		public, err := url.Parse(a.Config.PublicOrigin)
		if err != nil || public.Host == "" {
			a.error(w, fail("DAILY_SERVICE_UNAVAILABLE", 503))
			return
		}
		req.Host = public.Host
		bapeForwardHeaders(bapeRelayOperation{}, r, req)
		res, err := client.Do(req)
		if err != nil {
			a.error(w, fail("DAILY_SERVICE_UNAVAILABLE", 503))
			return
		}
		defer res.Body.Close()
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			var failure struct {
				Detail string `json:"detail"`
			}
			if res.StatusCode >= 400 && res.StatusCode <= 599 && json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&failure) == nil && failure.Detail != "" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(res.StatusCode)
				_ = json.NewEncoder(w).Encode(failure)
				return
			}
			a.error(w, fail("DAILY_SERVICE_UNAVAILABLE", 503))
			return
		}
		if err := a.dailyAuthority(r, brand, op); err != nil {
			a.error(w, err)
			return
		}
		for _, name := range []string{"Content-Type", "Content-Length", "Content-Disposition", "Content-Security-Policy", "Referrer-Policy"} {
			if value := res.Header.Get(name); value != "" {
				w.Header().Set(name, value)
			}
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(res.StatusCode)
		if _, err := io.Copy(w, res.Body); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}
