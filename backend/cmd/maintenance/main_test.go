package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestMaintenance(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, l) }()
	client := http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()

	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/customize_health", 200},
		{"HEAD", "/customize_health", 200},
		{"GET", "/api/core/v1/maintenance-status", 200},
		{"HEAD", "/api/core/v1/maintenance-status", 200},
		{"GET", "/customize_health?extra=1", 503},
		{"GET", "/customize_health/", 503},
		{"POST", "/customize_health", 503},
		{"POST", "/api/core/v1/maintenance-status", 503},
		{"GET", "/api/core/v1/me", 503},
		{"GET", "/api/core/v1/auth/login", 503},
		{"POST", "/api/core/v1/auth/logout", 503},
		{"PUT", "/api/core/v1/employees", 503},
		{"PATCH", "/api/core/v1/employees", 503},
		{"DELETE", "/api/core/v1/employees", 503},
		{"OPTIONS", "/", 503},
		{"HEAD", "/", 503},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, "http://"+l.Addr().String()+tc.path, strings.NewReader("synthetic input"))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Cookie", "fixture=synthetic")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			b, err := io.ReadAll(resp.Body)
			want := `{"status":"maintenance","business_available":false}`
			if tc.method == "HEAD" {
				want = ""
			}
			if err != nil || string(b) != want || resp.StatusCode != tc.status {
				t.Fatalf("got %d %q (%v)", resp.StatusCode, b, err)
			}
			for k, v := range map[string]string{
				"Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8",
				"X-Ops-Maintenance": "1", "X-Content-Type-Options": "nosniff",
				"Set-Cookie": "", "Location": "", "Access-Control-Allow-Origin": "",
			} {
				if resp.Header.Get(k) != v {
					t.Errorf("%s: got %q, want %q", k, resp.Header.Get(k), v)
				}
			}
		})
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("maintenance shutdown timed out")
	}
}
