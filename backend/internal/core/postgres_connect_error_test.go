package core

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"syscall"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestPostgresConnectCodes(t *testing.T) {
	dns := &net.DNSError{Name: "synthetic.private", IsNotFound: true}
	auth := &pgconn.PgError{Code: "28P01", Message: "synthetic-private-message"}
	for _, tc := range []struct {
		err  error
		want string
	}{
		{errors.Join(dns, auth), "POSTGRES_SQLSTATE_28P01"},
		{&pgconn.PgError{Code: "synthetic-private-message"}, "POSTGRES_SERVER_REJECTED"},
		{dns, "POSTGRES_DNS_FAILED"},
		{tls.RecordHeaderError{}, "POSTGRES_TLS_FAILED"},
		{syscall.ECONNREFUSED, "POSTGRES_CONNECTION_REFUSED"},
		{syscall.ENETUNREACH, "POSTGRES_NETWORK_UNREACHABLE"},
		{context.DeadlineExceeded, "POSTGRES_CONNECT_TIMEOUT"},
		{io.ErrUnexpectedEOF, "POSTGRES_CONNECTION_CLOSED"},
		{errors.New("synthetic-private-message"), "POSTGRES_CONNECT_UNCLASSIFIED"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			wrapped := fmt.Errorf("synthetic-private-connection: %w", tc.err)
			safe := postgresConnectFailure{classifyPostgresConnect(wrapped)}
			if got := DatabaseStartupCode(safe); got != tc.want || safe.Error() != "DATABASE_UNAVAILABLE" || errors.Is(safe, tc.err) {
				t.Fatalf("unexpected diagnostic %q", got)
			}
		})
	}
	if got := DatabaseStartupCode(auth); got != "DATABASE_UNAVAILABLE" {
		t.Fatalf("other errors must use the generic fallback, got %q", got)
	}
}
