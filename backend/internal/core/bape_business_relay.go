package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const bapeEmployeeUploadLimit = 21 << 20
const bapeDeviceUploadLimit = 130 << 20

type bapeRelayOperation struct {
	method, relative, upstream, action string
	maxBody                            int64
}

var bapeRelayOperations = []bapeRelayOperation{
	{"GET", "/device", "/device", "execute", 0},
	{"GET", "/tasks", "/tasks", "view", 0},
	{"POST", "/price-verifications/inspection", "/bape/price-verifications/inspection", "execute", bapeEmployeeUploadLimit},
	{"POST", "/price-verifications", "/bape/price-verifications", "execute", bapeEmployeeUploadLimit},
	{"GET", "/price-verifications/{tid}", "/bape/price-verifications/{tid}", "view", 0},
	{"GET", "/tasks/{tid}/bape-collection", "/tasks/{tid}/bape-collection", "view", 0},
	{"POST", "/tasks/{tid}/archive/retry", "/tasks/{tid}/archive/retry", "execute", 0},
	{"POST", "/tasks/{tid}/files/{fid}/access-authorizations", "/tasks/{tid}/files/{fid}/access-authorizations", "file.download", 0},
	{"GET", "/tasks/{tid}/files/{fid}", "/tasks/{tid}/files/{fid}", "file.download", 0},
	{"GET", "/tasks/{tid}/input", "/tasks/{tid}/input", "device", 0},
	{"GET", "/tasks/{tid}/bape-selection", "/tasks/{tid}/bape-selection", "device", 0},
	{"POST", "/tasks/{tid}/progress", "/tasks/{tid}/progress", "device", 8192},
	{"POST", "/tasks/{tid}/stop-proof", "/tasks/{tid}/stop-proof", "device", 4096},
	{"POST", "/tasks/{tid}/bape-collection", "/tasks/{tid}/bape-collection", "device", bapeDeviceUploadLimit},
	{"GET", "/tasks/{tid}/bape-collection/receipt", "/tasks/{tid}/bape-collection/receipt", "device", 0},
	{"POST", "/tasks/{tid}/bape-collection/receipt", "/tasks/{tid}/bape-collection/receipt", "device", 0},
}

func bapeRelayQuery(op bapeRelayOperation, r *http.Request) (string, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return "", fail("VALIDATION_ERROR", 422)
	}
	out := url.Values{}
	if op.relative == "/device" || op.relative == "/tasks" {
		for key, value := range map[string]string{"brand_id": bapeToolkitBrand, "application_id": bapeToolkitApp} {
			if values, ok := q[key]; ok && (len(values) != 1 || values[0] != value) {
				return "", fail("PERMISSION_DENIED", 403)
			}
			q.Del(key)
			out.Set(key, value)
		}
	}
	if op.relative == "/tasks" && q.Has("cursor") {
		values := q["cursor"]
		n, err := strconv.ParseUint(values[0], 10, 63)
		if len(values) != 1 || err != nil {
			return "", fail("VALIDATION_ERROR", 422)
		}
		out.Set("cursor", strconv.FormatUint(n, 10))
		q.Del("cursor")
	}
	if op.method == "GET" && r.PathValue("fid") != "" {
		values := q["authorization_id"]
		if len(values) != 1 || !validID(values[0]) {
			return "", fail("VALIDATION_ERROR", 422)
		}
		out.Set("authorization_id", values[0])
		q.Del("authorization_id")
	}
	if len(q) != 0 {
		return "", fail("VALIDATION_ERROR", 422)
	}
	return out.Encode(), nil
}

func validateBAPEMultipart(body []byte, contentType string) error {
	typ, params, err := mime.ParseMediaType(contentType)
	if err != nil || typ != "multipart/form-data" {
		return fail("VALIDATION_ERROR", 422)
	}
	partReader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	found := map[string]bool{}
	for {
		part, err := partReader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fail("VALIDATION_ERROR", 422)
		}
		name := part.FormName()
		if name == "brand_id" || name == "application_id" {
			if found[name] || part.FileName() != "" {
				return fail("VALIDATION_ERROR", 422)
			}
			b, err := io.ReadAll(io.LimitReader(part, 129))
			if err != nil {
				return fail("VALIDATION_ERROR", 422)
			}
			if (name == "brand_id" && string(b) != bapeToolkitBrand) || (name == "application_id" && string(b) != bapeToolkitApp) {
				return fail("PERMISSION_DENIED", 403)
			}
			found[name] = true
		}
		if err := part.Close(); err != nil {
			return fail("VALIDATION_ERROR", 422)
		}
	}
	if len(found) != 2 {
		return fail("VALIDATION_ERROR", 422)
	}
	return nil
}

type bapeLeaseResponse struct {
	header http.Header
	code   int
}

func (v *bapeLeaseResponse) Header() http.Header  { return v.header }
func (v *bapeLeaseResponse) WriteHeader(code int) { v.code = code }
func (v *bapeLeaseResponse) Write(p []byte) (int, error) {
	if v.code == 0 {
		v.code = 200
	}
	return len(p), nil
}

func (a *App) bapeDeviceAuthority(r *http.Request, tid string) error {
	eid := r.Header.Get("X-P4-Execution-Id")
	if !validID(eid) || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
		return fail("UNAUTHENTICATED", 401)
	}
	generation, e1 := strconv.ParseInt(r.Header.Get("X-P4-Resource-Generation"), 10, 64)
	fence, e2 := strconv.ParseInt(r.Header.Get("X-P4-Fencing-Token"), 10, 64)
	if e1 != nil || e2 != nil {
		return fail("VALIDATION_ERROR", 422)
	}
	body, _ := json.Marshal(map[string]any{"task_id": tid, "application_id": bapeToolkitApp, "brand_id": bapeToolkitBrand,
		"lease_id": r.Header.Get("X-P4-Lease-Id"), "resource_generation": generation, "resource_id": r.Header.Get("X-P4-Resource-Id"), "fencing_token": fence})
	// Use the same registered authentication and lease decision as the employee
	// collector. The outgoing check cannot inherit a browser cookie or caller URL.
	req, err := http.NewRequestWithContext(r.Context(), "POST", "/api/core/v1/automation/executions/"+eid+"/lease-checks", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", r.Header.Get("Authorization"))
	req.Header.Set("Content-Type", "application/json")
	answer := bapeLeaseResponse{header: http.Header{}}
	a.Mux.ServeHTTP(&answer, req)
	if answer.code != 200 {
		switch answer.code {
		case 401, 403, 404, 409, 422:
			return fail("BAPE_DEVICE_LEASE_REQUIRED", answer.code)
		}
		return fail("BAPE_DEVICE_LEASE_UNAVAILABLE", 503)
	}
	return nil
}

func (a *App) bapeRelayAuthority(op bapeRelayOperation, r *http.Request) error {
	tid := r.PathValue("tid")
	if tid != "" && !validID(tid) || r.PathValue("fid") != "" && !validID(r.PathValue("fid")) {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	if op.action == "device" {
		return a.bapeDeviceAuthority(r, tid)
	}
	if len(r.CookiesNamed(sessionCookie)) != 1 {
		return fail("UNAUTHENTICATED", 401)
	}
	p, err := (&SessionIdentity{}).Authenticate(a, r)
	if err != nil {
		return err
	}
	db := a.DB.WithContext(r.Context())
	if err := authorize(db, p, bapeToolkitBrand, "P4", bapeToolkitApp, op.action); err != nil {
		return err
	}
	if tid == "" {
		return nil
	}
	if op.action == "file.download" {
		if err := authorize(db, p, bapeToolkitBrand, "P4", bapeToolkitApp, "view"); err != nil {
			return err
		}
	}
	if a.Config.SharedWorkload == nil {
		return fail("TASK_WORKSPACE_UNAVAILABLE", 503)
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: bapeToolkitApp, brand: bapeToolkitBrand}
	var row serviceTaskWorkspace
	err = db.Select("employee_id").Take(&row, "task_key = ?", scope.key("task", tid)).Error
	if err := authorizationLookup(err, "RESOURCE_NOT_FOUND", 404); err != nil {
		return err
	}
	if row.EmployeeID != p.EmployeeID {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	return nil
}

func bapeForwardHeaders(op bapeRelayOperation, r, up *http.Request) {
	names := []string{"Content-Type", "Idempotency-Key"}
	if op.action == "device" {
		names = append(names, "Authorization", "X-P4-Execution-Id", "X-P4-Resource-Generation", "X-P4-Resource-Id", "X-P4-Lease-Id", "X-P4-Fencing-Token", "X-P4-Bape-Protocol", "X-P4-Bape-Collector-Key", "X-P4-Bape-Run-Id", "X-P4-Bape-Manifest-SHA256")
	} else {
		names = append(names, "Origin", "X-CSRF-Token")
		for _, name := range []string{sessionCookie, csrfCookie} {
			if c, err := r.Cookie(name); err == nil {
				up.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
			}
		}
	}
	for _, name := range names {
		if values := r.Header.Values(name); len(values) == 1 {
			up.Header.Set(name, values[0])
		}
	}
}

func (a *App) bapeRelay(op bapeRelayOperation, client *http.Client, origin string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		// The public Portal terminates TLS for employee sessions. Device lease
		// credentials still require the direct TLS listener.
		if (op.action == "device" && r.TLS == nil) || r.Method != op.method || r.URL.RawPath != "" {
			a.error(w, fail("RESOURCE_NOT_FOUND", 404))
			return
		}
		q, err := bapeRelayQuery(op, r)
		if err != nil {
			a.error(w, err)
			return
		}
		if err = a.bapeRelayAuthority(op, r); err != nil {
			a.error(w, err)
			return
		}
		if r.ContentLength > op.maxBody || op.maxBody == 0 && (r.ContentLength != 0 || len(r.TransferEncoding) != 0) {
			a.error(w, fail("FILE_SIZE_LIMIT", 413))
			return
		}
		var body io.Reader
		if op.maxBody > 0 {
			bounded := http.MaxBytesReader(w, r.Body, op.maxBody)
			if op.maxBody == bapeEmployeeUploadLimit {
				data, err := io.ReadAll(bounded)
				if err != nil {
					a.bapeRelayReadError(w, err)
					return
				}
				if err := validateBAPEMultipart(data, r.Header.Get("Content-Type")); err != nil {
					a.error(w, err)
					return
				}
				body = bytes.NewReader(data)
			} else {
				body = bounded
			}
		}
		suffix := strings.NewReplacer("{tid}", r.PathValue("tid"), "{fid}", r.PathValue("fid")).Replace(op.upstream)
		target := origin + "/api/p4/v1" + suffix
		if q != "" {
			target += "?" + q
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Minute)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, op.method, target, body)
		if err != nil {
			a.error(w, fail("BAPE_SERVICE_UNAVAILABLE", 503))
			return
		}
		req.ContentLength = r.ContentLength
		bapeForwardHeaders(op, r, req)
		response, err := client.Do(req)
		if err != nil {
			a.bapeRelayReadError(w, err)
			return
		}
		defer response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			var e struct {
				Detail string `json:"detail"`
			}
			if response.StatusCode >= 400 && response.StatusCode <= 599 && json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&e) == nil && validID(e.Detail) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(response.StatusCode)
				_ = json.NewEncoder(w).Encode(e)
				return
			}
			a.error(w, fail("BAPE_SERVICE_UNAVAILABLE", 503))
			return
		}
		if op.method == "GET" && op.action != "device" {
			if err := a.bapeRelayAuthority(op, r); err != nil {
				a.error(w, err)
				return
			}
		}
		for _, key := range []string{"Content-Type", "Content-Length", "Content-Disposition", "X-File-SHA256"} {
			if v := response.Header.Get(key); v != "" {
				w.Header().Set(key, v)
			}
		}
		w.WriteHeader(response.StatusCode)
		if _, err := io.Copy(w, response.Body); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}
func (a *App) bapeRelayReadError(w http.ResponseWriter, err error) {
	var size *http.MaxBytesError
	if errors.As(err, &size) {
		a.error(w, fail("FILE_SIZE_LIMIT", 413))
		return
	}
	a.error(w, fail("BAPE_SERVICE_UNAVAILABLE", 503))
}
