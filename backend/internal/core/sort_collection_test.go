package core

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRetiredCollectionHasNoEmployeeRoutes(t *testing.T) {
	app := testApp(t)
	base := "/api/core/v1/p3-sort-collections/sample"
	item := base + "/" + strings.Repeat("a", 64)
	for _, route := range []struct{ method, path string }{
		{"GET", base}, {"GET", item}, {"GET", item + "/collection-request"},
		{"PUT", item + "/request"}, {"PUT", item + "/capture"},
		{"POST", item + "/image-reviews"}, {"GET", item + "/image-reviews/record"}, {"PUT", item + "/image-reviews/record"},
		{"PUT", item + "/execution"}, {"GET", item + "/execution"}, {"POST", item + "/execution/claim"},
		{"POST", item + "/execution/check"}, {"PUT", item + "/execution/result"},
	} {
		for _, actor := range []string{"", "admin", "user"} {
			r := httptest.NewRequest(route.method, route.path, nil)
			r.Header.Set("X-Synthetic-Identity", actor)
			if _, pattern := app.Mux.Handler(r); pattern != "" {
				t.Fatalf("retired route still registered: %s", pattern)
			}
			w := httptest.NewRecorder()
			app.ServeHTTP(w, r)
			want := http.StatusNotFound
			if basePlatformDelivery && (route.method != "GET" || strings.HasSuffix(route.path, "/collection-request")) {
				want = http.StatusServiceUnavailable
			}
			if w.Code != want {
				t.Fatalf("%s %s: got %d, want %d", route.method, route.path, w.Code, want)
			}
		}
	}
	for _, suffix := range []string{"", "/fixture/content", "/fixture/content/" + textHash("fixture")} {
		checkRetiredToolkit(t, app, "/application-toolkits/sample/retired-sort"+suffix, "admin", http.StatusForbidden)
	}
}
