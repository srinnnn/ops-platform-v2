package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/srinnnn/ops-core/internal/uacpreflight"
	"io"
	"os"
)

func main() {
	if run(os.Args[1:], os.Stdout) != nil {
		fmt.Fprintln(os.Stderr, "UAC_PREFLIGHT_FAILED")
		os.Exit(1)
	}
}
func run(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("uac-preflight", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("config", "", "Nonsecret offline endpoint config; not approval evidence")
	execute := flags.Bool("execute", false, "Disabled: real communication requires a separately approved trusted endpoint admission mechanism")
	if flags.Parse(args) != nil || flags.NArg() != 0 || *path == "" {
		return errors.New("CONFIGURATION_REQUIRED")
	}
	f, e := os.Open(*path)
	if e != nil {
		return errors.New("CONFIGURATION_UNAVAILABLE")
	}
	defer f.Close()
	raw, e := io.ReadAll(io.LimitReader(f, 8193))
	if e != nil || len(raw) > 8192 {
		return errors.New("CONFIGURATION_INVALID")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var c uacpreflight.Config
	if decoder.Decode(&c) != nil {
		return errors.New("CONFIGURATION_INVALID")
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return errors.New("CONFIGURATION_INVALID")
	}
	r := uacpreflight.Check(context.Background(), c, *execute)
	if e = json.NewEncoder(out).Encode(r); e != nil {
		return errors.New("REPORT_UNAVAILABLE")
	}
	if r.ConfigurationStatus != "PASS" || r.ErrorCode != "" {
		return errors.New("PREFLIGHT_NOT_PASSED")
	}
	return nil
}
