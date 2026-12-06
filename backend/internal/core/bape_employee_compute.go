package core

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
)

// Only the selected employee archive and a fixed, registered Functions operation
// enter the request. The server performs all workbook parsing and dispatch.
func (a *App) bapeArchivedCompute(client *http.Client, origin string, create bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, err := a.Identity.Authenticate(a, r)
		if err != nil {
			a.error(w, err)
			return
		}
		shop := r.PathValue("shop")
		scope := bapeEmployeeScope(r)
		db := a.DB.WithContext(r.Context())
		authorize := func() error {
			if err := bapeWorkPermission(db, p, shop, scope, "execute"); err != nil {
				return err
			}
			if create {
				return bapeWorkPermission(db, p, shop, workspaceScope{module: "P4", app: bapeToolkitApp, brand: bapeToolkitBrand}, "execute")
			}
			return nil
		}
		if err = authorize(); err != nil {
			a.error(w, err)
			return
		}
		var in struct {
			File       string            `json:"file_id"`
			Mapping    map[string]any    `json:"mapping"`
			Exclusions map[string]string `json:"exclusions"`
		}
		if r.URL.RawQuery != "" {
			a.error(w, fail("VALIDATION_ERROR", 422))
			return
		}
		if r.ContentLength != 0 {
			r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
			if err = decode(r, &in); err != nil {
				a.error(w, err)
				return
			}
		}
		id := r.PathValue("file")
		if create {
			id = in.File
			if in.Mapping == nil || !validWorkspaceIdempotencyKey(r.Header.Get("Idempotency-Key")) || len(r.Header.Get("Idempotency-Key")) > 128 {
				a.error(w, fail("INVALID_BAPE_REQUEST", 422))
				return
			}
		} else if in.File != "" && in.File != id {
			a.error(w, fail("INVALID_BAPE_REQUEST", 422))
			return
		}
		if !validSHA256(id) || len(in.Exclusions) > 5000 {
			a.error(w, fail("INVALID_BAPE_REQUEST", 422))
			return
		}
		access := a.bapeWorkbookAccess(r, p, shop, id, "execute")
		row, err := a.loadArchiveOriginal(r.Context(), access, id)
		if err != nil {
			a.error(w, err)
			return
		}
		file, err := a.openStored(row)
		if err != nil {
			a.error(w, err)
			return
		}
		defer file.Close()
		if err = verifyArchiveOriginal(file, row); err != nil {
			a.error(w, err)
			return
		}
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		part, err := form.CreateFormFile("file", row.OriginalName)
		if err == nil {
			_, err = io.CopyN(part, file, row.Size)
		}
		if err != nil {
			a.error(w, fail("FILE_INTEGRITY_ERROR", 503))
			return
		}
		path := "/api/p3/v1/brands/" + bapeToolkitBrand + "/bape-price-source"
		fields := map[string]string{}
		if create || scope.module == "P4" {
			path = "/api/p4/v1/bape/price-verifications"
			if !create {
				path += "/inspection"
			}
			fields["shop_id"], fields["brand_id"], fields["application_id"] = shop, bapeToolkitBrand, bapeToolkitApp
			if in.Mapping != nil {
				mapping, _ := json.Marshal(in.Mapping)
				if in.Exclusions == nil {
					in.Exclusions = map[string]string{}
				}
				exclusions, _ := json.Marshal(in.Exclusions)
				fields["mapping"], fields["exclusions"] = string(mapping), string(exclusions)
			}
		} else if in.Mapping != nil {
			if in.Exclusions == nil {
				in.Exclusions = map[string]string{}
			}
			options, _ := json.Marshal(map[string]any{"source_sha256": id, "mapping": in.Mapping, "exclusions": in.Exclusions})
			fields["options"] = string(options)
		}
		for k, v := range fields {
			if err = form.WriteField(k, v); err != nil {
				a.error(w, err)
				return
			}
		}
		if err = form.Close(); err != nil {
			a.error(w, err)
			return
		}
		if body.Len() > bapeEmployeeUploadLimit {
			a.error(w, fail("FILE_SIZE_LIMIT", 413))
			return
		}
		up, err := http.NewRequestWithContext(r.Context(), "POST", origin+path, &body)
		if err != nil {
			a.error(w, fail("BAPE_SERVICE_UNAVAILABLE", 503))
			return
		}
		bapeForwardHeaders(bapeRelayOperation{action: "execute"}, r, up)
		up.Header.Set("Content-Type", form.FormDataContentType())
		if err = access.authorize(db); err != nil {
			a.error(w, err)
			return
		}
		if err = authorize(); err != nil {
			a.error(w, err)
			return
		}
		resp, err := client.Do(up)
		if err != nil {
			a.error(w, fail("BAPE_SERVICE_UNAVAILABLE", 503))
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			var e struct {
				Detail string `json:"detail"`
				Code   string `json:"code"`
				Error  struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if resp.StatusCode >= 400 && resp.StatusCode <= 599 && json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&e) == nil {
				if e.Detail == "" {
					e.Detail = e.Code
				}
				if e.Detail == "" {
					e.Detail = e.Error.Code
				}
				if validID(e.Detail) {
					a.error(w, fail(e.Detail, resp.StatusCode))
					return
				}
			}
			a.error(w, fail("BAPE_SERVICE_UNAVAILABLE", 503))
			return
		}
		if err = access.authorize(db); err != nil {
			a.error(w, err)
			return
		}
		if err = authorize(); err != nil {
			a.error(w, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		if _, err = io.Copy(w, resp.Body); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}
