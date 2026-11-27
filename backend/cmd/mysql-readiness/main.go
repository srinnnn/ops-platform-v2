package main

import (
	"encoding/json"
	"errors"
	"flag"
	mysqldriver "github.com/go-sql-driver/mysql"
	"github.com/srinnnn/ops-core/internal/core"
	"io"
	"net"
	"os"
	"regexp"
	"strconv"
	"strings"
)

var sourceCommit = "unversioned"

type report struct {
	Engine        string `json:"engine"`
	Source        string `json:"source_commit"`
	Configuration string `json:"configuration"`
	Connection    string `json:"connection"`
	Migration     string `json:"migration"`
	Integration   string `json:"integration"`
	Code          string `json:"code,omitempty"`
}

func main() { os.Exit(run(os.Args[1:], os.Stdout)) }

// This tool has no execute path: LoadConfig reads nonsecret JSON only. Never
// call OpenDB, a credential provider, DNS, Ping, migrations or real test scripts.
func run(args []string, out io.Writer) int {
	result := report{Engine: "mysql", Source: sourceCommit, Configuration: "BLOCKED", Connection: "NOT_RUN", Migration: "NOT_RUN", Integration: "NOT_RUN"}
	flags := flag.NewFlagSet("mysql-readiness", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("config", "", "Approved nonsecret isolated configuration JSON")
	code := 0
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *path == "" {
		result.Code = "CONFIGURATION_REQUIRED"
		code = 2
	} else {
		c, err := core.LoadConfig(*path)
		if err != nil {
			result.Code = "CONFIGURATION_INVALID"
			code = 2
		} else if err = validateTarget(c); err != nil {
			result.Code = "ISOLATED_TARGET_INVALID"
			code = 2
		} else {
			result.Configuration = "VALIDATED_OFFLINE"
		}
	}
	if json.NewEncoder(out).Encode(result) != nil {
		return 2
	}
	return code
}
func validateTarget(c core.Config) error {
	bad := errors.New("ISOLATED_TARGET_INVALID")
	if c.DatabaseDriver != "mysql" || (c.Mode != "local" && c.Mode != "test") || c.DatabaseSecretRef == "" || c.HA != nil {
		return bad
	}
	d, err := mysqldriver.ParseDSN(c.DatabaseDSN)
	if err != nil || d.Net != "tcp" || d.Passwd != "" || d.User == "" || d.MultiStatements || d.AllowAllFiles || d.TLSConfig == "skip-verify" {
		return bad
	}
	// Do not call a DSN containing arbitrary session variables or password-like
	// query parameters validated. This conservative offline profile is not the
	// production driver contract and never opens a connection.
	for key := range d.Params {
		if key != "charset" {
			return bad
		}
	}
	host, port, err := net.SplitHostPort(d.Addr)
	if err != nil || (host != "127.0.0.1" && host != "::1") || !strings.HasPrefix(d.DBName, "ops_core_test_") || len(d.DBName) > 64 || len(d.DBName) <= len("ops_core_test_") || !name.MatchString(d.DBName) {
		return bad
	}
	n, e := strconv.Atoi(port)
	if e != nil || n < 1 || n > 65535 {
		return bad
	}
	return nil
}

var name = regexp.MustCompile(`^[A-Za-z0-9_]+$`)
