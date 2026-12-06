package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

// The existing probe listener stays unchanged. The private port serves the BAPE
// workflow and its explicitly registered Core callbacks.
func serveBAPEShopsTLS(a *core.App, logs *serviceLogs, bee *beeReleaseStartup, stop func()) (func(), error) {
	dir := os.Getenv("OPS_BAPE_SHOPS_TLS_DIR")
	if core.BasePlatformDelivery() {
		if dir != "" {
			return nil, errors.New("BASE_PLATFORM_BAPE_TLS_FORBIDDEN")
		}
		return func() {}, nil
	}
	if dir == "" {
		if bee != nil {
			a.InstallSITBAPEEmployeePortal()
		}
		return func() {}, nil
	}
	if bee == nil {
		return nil, errors.New("BAPE_SHOPS_TLS_SCOPE_INVALID")
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"))
	if err != nil {
		return nil, errors.New("BAPE_SHOPS_TLS_CERTIFICATE_INVALID")
	}
	pem, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	roots := x509.NewCertPool()
	if err != nil || !roots.AppendCertsFromPEM(pem) {
		return nil, errors.New("BAPE_SHOPS_TLS_CA_INVALID")
	}
	h, err := a.InstallSITBAPEShops(roots)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", ":8443")
	if err != nil {
		return nil, errors.New("BAPE_SHOPS_TLS_LISTEN_FAILED")
	}
	s := &http.Server{Handler: logs.handler(h), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Minute, WriteTimeout: 16 * time.Minute, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 32768,
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := s.ServeTLS(ln, "", ""); err != nil && !errors.Is(err, http.ErrServerClosed) {
			stop()
		}
	}()
	return func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.Shutdown(ctx); err != nil {
			_ = s.Close()
		}
		<-done
	}, nil
}
