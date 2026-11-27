package main

import (
	"encoding/json"
	"errors"
	"flag"
	"github.com/srinnnn/ops-core/internal/core"
	"io"
	"net/url"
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
	result := report{Engine: "postgres", Source: sourceCommit, Configuration: "BLOCKED", Connection: "NOT_RUN", Migration: "NOT_RUN", Integration: "NOT_RUN"}
	flags := flag.NewFlagSet("postgres-readiness", flag.ContinueOnError)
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
	if c.DatabaseDriver != "postgres" || (c.Mode != "local" && c.Mode != "test") || c.DatabaseSecretRef == "" || c.HA != nil {
		return bad
	}
	u, err := url.Parse(c.DatabaseDSN)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.User == nil || u.User.Username() == "" || u.Fragment != "" {
		return bad
	}
	if _, ok := u.User.Password(); ok {
		return bad
	}
	if p := u.Port(); p != "" {
		n, e := strconv.Atoi(p)
		if e != nil || n < 1 || n > 65535 {
			return bad
		}
	}
	host := u.Hostname()
	dbName := strings.TrimPrefix(u.Path, "/")
	if (host != "127.0.0.1" && host != "::1") || !strings.HasPrefix(dbName, "ops_core_test_") || len(dbName) > 63 || len(dbName) <= len("ops_core_test_") || !name.MatchString(dbName) {
		return bad
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return bad
	}
	for k, v := range q {
		if len(v) != 1 || (k != "sslmode" && k != "connect_timeout" && k != "application_name") {
			return bad
		}
	}
	if s := q.Get("connect_timeout"); s != "" {
		n, e := strconv.Atoi(s)
		if e != nil || n < 1 || n > 30 {
			return bad
		}
	}
	if s := q.Get("sslmode"); s != "require" && s != "verify-ca" && s != "verify-full" {
		return bad
	}
	return nil
}

var name = regexp.MustCompile(`^[A-Za-z0-9_]+$`)
