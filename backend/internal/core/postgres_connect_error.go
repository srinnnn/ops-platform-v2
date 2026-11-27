package core

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"syscall"

	"github.com/jackc/pgx/v5/pgconn"
)

// Discard the driver error at the connection boundary: it may contain the DSN.
type postgresConnectFailure struct{ code string }

func (postgresConnectFailure) Error() string { return "DATABASE_UNAVAILABLE" }

// DatabaseStartupCode returns a public diagnostic for serve's stderr.
func DatabaseStartupCode(err error) string {
	var failure postgresConnectFailure
	if errors.As(err, &failure) {
		return failure.code
	}
	return "DATABASE_UNAVAILABLE"
}

func classifyPostgresConnect(err error) string {
	var server *pgconn.PgError
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var record tls.RecordHeaderError
	var alert tls.AlertError
	var network net.Error
	switch {
	case errors.As(err, &server):
		switch state := server.SQLState(); state {
		case "28P01", "28000", "3D000", "42501", "53300", "57P03":
			return "POSTGRES_SQLSTATE_" + state
		}
		return "POSTGRES_SERVER_REJECTED"
	case errors.As(err, &dns):
		return "POSTGRES_DNS_FAILED"
	case errors.As(err, &cert), errors.As(err, &record), errors.As(err, &alert):
		return "POSTGRES_TLS_FAILED"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "POSTGRES_CONNECTION_REFUSED"
	case errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EHOSTUNREACH):
		return "POSTGRES_NETWORK_UNREACHABLE"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &network) && network.Timeout():
		return "POSTGRES_CONNECT_TIMEOUT"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, syscall.ECONNRESET):
		return "POSTGRES_CONNECTION_CLOSED"
	default:
		return "POSTGRES_CONNECT_UNCLASSIFIED"
	}
}
