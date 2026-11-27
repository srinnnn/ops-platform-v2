package main

import (
	"net"
	"net/netip"
	"strconv"

	"github.com/srinnnn/ops-core/internal/core"
)

// validatedListenAddress never resolves a hostname. Explicit IP binding avoids
// a DNS result changing the scope checked here before net.Listen runs.
func validatedListenAddress(c core.Config, address string, allowNonLoopback bool) (string, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil || port == "" {
		return "", startupFailure("LISTEN_ADDRESS_INVALID")
	}
	for _, ch := range port {
		if ch < '0' || ch > '9' {
			return "", startupFailure("LISTEN_ADDRESS_INVALID")
		}
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return "", startupFailure("LISTEN_ADDRESS_INVALID")
	}
	if host == "localhost" {
		host = "127.0.0.1"
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || ip.Zone() != "" {
		return "", startupFailure("LISTEN_ADDRESS_INVALID")
	}
	ip = ip.Unmap()
	if !ip.IsLoopback() {
		if !allowNonLoopback {
			return "", startupFailure("APPROVED_LOOPBACK_LISTENER_REQUIRED")
		}
		if (c.Mode != "local" && c.Mode != "production") || c.EnableLocal {
			return "", startupFailure("NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION")
		}
		if p == 0 || (!ip.IsUnspecified() && !ip.IsGlobalUnicast()) {
			return "", startupFailure("LISTEN_ADDRESS_INVALID")
		}
	}
	return net.JoinHostPort(ip.String(), strconv.FormatUint(p, 10)), nil
}
