package core

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

const antaImageApp = "p2-dam"
const antaImageRoute = "/api/core/v1/anta/workbench-images/"

var antaImageRoutes = [...]string{
	"PUT " + antaImageRoute + "{image_id}",
	"GET " + antaImageRoute + "{image_id}",
	"GET " + antaImageRoute + "{image_id}/content",
}

func (a *App) antaPermissions(query url.Values) bool {
	if a.antaImages == nil || a.Config.AntaImageBrandID == "" {
		return false
	}
	expected := url.Values{"brand_id": {a.Config.AntaImageBrandID}, "module_id": {"P2"}, "application_id": {antaImageApp}}
	return query.Encode() == expected.Encode()
}

func (c Config) validateAntaImages() error {
	if c.AntaImageBrandID == "" {
		return nil
	}
	if !validUploadKey(c.AntaImageBrandID) || c.SharedNASRoot == "" || c.EnableLocal || (c.Mode != "test" &&
		(c.Mode != "production" || c.HA == nil || c.HA.ClusterID != sitWorkspaceCluster || c.HA.DeploymentEnvironment != "sit" ||
			c.PublicOrigin != "https://rscsiyu-sit.baozun.com")) {
		return errors.New("ANTA_IMAGE_SCOPE_INVALID")
	}
	return nil
}

func (a *App) registerAntaImages() error {
	if a.Config.SharedNASRoot == "" || (a.Config.Mode != "test" && (a.Config.HA == nil || a.Config.HA.DeploymentEnvironment != "sit" || a.Config.HA.ClusterID != sitWorkspaceCluster)) {
		return nil
	}
	if !a.DB.Migrator().HasTable(&antaImage{}) {
		if a.Config.AntaImageBrandID == "" {
			return nil
		}
		return errors.New("ANTA_IMAGE_MIGRATION_REQUIRED")
	}
	if err := readAntaImageBinding(a.DB, a.Config.AntaImageBrandID); err != nil {
		return err
	}
	if err := validateAntaImageSchema(a.DB); err != nil {
		return err
	}
	s := &antaImageStore{app: a, clock: now}
	a.antaImages = s
	if a.Config.AntaImageBrandID == "" {
		return nil
	}
	for _, route := range antaImageRoutes {
		a.Mux.HandleFunc(route, s.handle)
	}
	return nil
}

func antaImageName(r *http.Request, raw []byte) (string, error) {
	names := r.Header.Values("X-Image-Name")
	if len(names) != 1 {
		return "", fail("IMAGE_NAME_INVALID", 422)
	}
	name, err := url.PathUnescape(names[0])
	if err != nil || !utf8.ValidString(name) || len(name) > 255 || strings.TrimSpace(name) != name || name == "" ||
		strings.ContainsAny(name, "/\\:") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return "", fail("IMAGE_NAME_INVALID", 422)
	}
	mime := http.DetectContentType(raw)
	ext := strings.ToLower(path.Ext(name))
	valid := (mime == "image/jpeg" && (ext == ".jpg" || ext == ".jpeg")) || (mime == "image/png" && ext == ".png") || (mime == "image/webp" && ext == ".webp")
	if !valid {
		return "", fail("IMAGE_FORMAT_UNSUPPORTED", 415)
	}
	return name, nil
}

func (s *antaImageStore) handle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	id := r.PathValue("image_id")
	if !validUploadKey(id) || r.URL.RawQuery != "" || r.URL.RawPath != "" || (r.Method != "GET" && r.Method != "PUT") {
		s.app.error(w, fail("RESOURCE_NOT_FOUND", 404))
		return
	}
	if len(r.CookiesNamed(sessionCookie)) != 1 {
		s.app.error(w, fail("UNAUTHENTICATED", 401))
		return
	}
	employee, err := (&SessionIdentity{}).Authenticate(s.app, r)
	if err != nil {
		s.app.error(w, err)
		return
	}
	check := func(tx *gorm.DB) error {
		session, err := readLoginSessionDB(tx, r)
		if err != nil {
			return err
		}
		if session.EmployeeID != employee.EmployeeID {
			return fail("UNAUTHENTICATED", 401)
		}
		if err := authorize(tx, employee, s.app.Config.AntaImageBrandID, "P2", antaImageApp, "view"); err != nil {
			return err
		}
		if r.Method == "PUT" {
			if err := s.app.checkCSRF(r, session); err != nil {
				return err
			}
			return authorize(tx, employee, s.app.Config.AntaImageBrandID, "P2", antaImageApp, "workbench.post")
		}
		return nil
	}
	db := s.app.DB.WithContext(r.Context())
	if err := check(db); err != nil {
		s.app.error(w, err)
		return
	}
	key := antaImageKey(s.app.Config.AntaImageBrandID, employee.EmployeeID, id)
	var row antaImage
	status := http.StatusOK
	if r.Method == "PUT" {
		limit := s.app.Config.MaxFileBytes
		if r.ContentLength > limit {
			s.app.error(w, fail("FILE_SIZE_LIMIT", 413))
			return
		}
		select {
		case s.app.uploadSlots <- struct{}{}:
			defer func() { <-s.app.uploadSlots }()
		default:
			s.app.error(w, fail("UPLOAD_CAPACITY_UNAVAILABLE", 503))
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
		if err != nil {
			var limitErr *http.MaxBytesError
			if errors.As(err, &limitErr) {
				s.app.error(w, fail("FILE_SIZE_LIMIT", 413))
			} else {
				s.app.error(w, fail("IMAGE_BODY_INCOMPLETE", 400))
			}
			return
		}
		name, err := antaImageName(r, raw)
		if err != nil {
			s.app.error(w, err)
			return
		}
		h := sha256.Sum256(raw)
		fingerprint := hex.EncodeToString(h[:])
		until := s.clock().UTC().Add(antaImageLifetime).Truncate(time.Microsecond)
		saved, created, err := s.put(r.Context(), employee, antaImage{Key: key, Name: name, SHA256: &fingerprint, ExpiresAt: &until}, raw, check)
		if err != nil {
			s.app.error(w, err)
			return
		}
		row = saved
		if created {
			status = http.StatusCreated
		}
	} else {
		if err := db.Take(&row, "key = ?", key).Error; err != nil {
			s.app.error(w, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/content") {
			if !s.live(row) {
				s.app.error(w, fail("IMAGE_EXPIRED", 410))
				return
			}
			root, err := s.root(false)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					err = fail("IMAGE_UPLOAD_PENDING", 409)
				}
				s.app.error(w, err)
				return
			}
			defer root.Close()
			raw, err := antaReadFile(root, row, s.app.Config.MaxFileBytes)
			if !s.live(row) {
				s.app.error(w, fail("IMAGE_EXPIRED", 410))
				return
			}
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					err = fail("IMAGE_UPLOAD_PENDING", 409)
				}
				s.app.error(w, err)
				return
			}
			if err := check(db); err != nil {
				s.app.error(w, err)
				return
			}
			if !s.live(row) {
				s.app.error(w, fail("IMAGE_EXPIRED", 410))
				return
			}
			w.Header().Set("Content-Type", http.DetectContentType(raw))
			_, _ = w.Write(raw)
			return
		}
	}
	result := map[string]any{"image_id": id, "image_name": row.Name}
	if s.live(row) {
		result["expires_at"] = row.ExpiresAt
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(result)
}
