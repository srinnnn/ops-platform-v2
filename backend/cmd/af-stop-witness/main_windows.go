// Command af-stop-witness checks the original Windows execution host.
// The caller must authenticate the host and bind stop_digest to the challenge.
package main

import (
	"bytes"
	"crypto"
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/srinnnn/ops-core/internal/afwitness"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type binding struct {
	Task, Execution string
	LastSeen        time.Time
}

type record struct {
	binding
	Seed []byte
}

var (
	idPattern     = regexp.MustCompile("^[0-9a-f]{32}$")
	digestPattern = regexp.MustCompile("^[0-9a-f]{128}$")
	utcPattern    = regexp.MustCompile("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+]00:00)$")
	errInput      = errors.New("请检查任务、执行编号、UTC 时间及停止摘要")
	errFile       = errors.New("请检查本机凭据文件和当前 Windows 用户")
)

func parseUTC(s string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil || !utcPattern.MatchString(s) || t.IsZero() {
		return time.Time{}, errInput
	}
	return t.UTC(), nil
}

func parseBinding(task, execution, lastSeen string) (binding, error) {
	seen, err := parseUTC(lastSeen)
	if err != nil || !idPattern.MatchString(task) || !idPattern.MatchString(execution) {
		return binding{}, errInput
	}
	return binding{task, execution, seen}, nil
}

// Decode tokens explicitly: json.Unmarshal silently accepts duplicate keys
// and case-insensitive aliases when decoding into a struct.
func readChallenge(in io.Reader, b binding) (time.Time, []byte, error) {
	data, err := io.ReadAll(io.LimitReader(in, 2049))
	if err != nil || len(data) > 2048 {
		return time.Time{}, nil, errInput
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return time.Time{}, nil, errInput
	}
	fields := make(map[string]string)
	for dec.More() {
		tok, err := dec.Token()
		k, ok := tok.(string)
		_, duplicate := fields[k]
		var v string
		if err != nil || !ok || duplicate || dec.Decode(&v) != nil || v == "" {
			return time.Time{}, nil, errInput
		}
		fields[k] = v
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') || len(fields) != 5 {
		return time.Time{}, nil, errInput
	}
	if _, err := dec.Token(); err != io.EOF {
		return time.Time{}, nil, errInput
	}
	bound, err := parseBinding(fields["task_id"], fields["execution_id"], fields["last_seen"])
	observed, timeErr := parseUTC(fields["observed_at"])
	if err != nil || timeErr != nil || bound != b || !digestPattern.MatchString(fields["stop_digest"]) {
		return time.Time{}, nil, errInput
	}
	digest, err := hex.DecodeString(fields["stop_digest"])
	return observed, digest, err
}

func sign(in io.Reader, r record, now func() time.Time, inspect func(binding) (bootEvidence, error)) ([]byte, error) {
	observed, digest, err := readChallenge(in, r.binding)
	if err != nil || len(r.Seed) != ed25519.SeedSize {
		return nil, errInput
	}
	fresh := func() bool {
		age := now().Sub(observed)
		return age >= 0 && age <= 2*time.Minute
	}
	if !fresh() {
		return nil, errors.New("请重新获取两分钟内的核实请求")
	}
	boot, err := inspect(r.binding)
	if err != nil {
		return nil, err
	}
	// A full reboot terminates the previous process and its local channels.
	between := func(t time.Time) bool { return t.After(r.LastSeen) && t.Before(observed) }
	if !between(boot.kernel) || !between(boot.full) || boot.full.Sub(boot.kernel).Abs() > 2*time.Minute || !fresh() {
		return nil, errors.New("未确认最后心跳和有效核实时间之间有完整重启")
	}
	key := ed25519.NewKeyFromSeed(r.Seed)
	defer clear(key)
	h := sha512.Sum512(afwitness.BoundMessage(r.Task, r.Execution, r.LastSeen, observed, digest))
	return key.Sign(nil, h[:], &ed25519.Options{Hash: crypto.SHA512, Context: "ops.af.stop.v1"})
}

func initialize(path string, b binding) ([]byte, error) {
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return nil, errors.New("请选择尚不存在的本机文件")
	}
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		return nil, errFile
	}
	defer clear(priv)
	plain, err := json.Marshal(record{b, priv[:ed25519.SeedSize]})
	if err != nil {
		return nil, errFile
	}
	defer clear(plain)
	sealed, err := dpapi(plain, true)
	if err != nil {
		return nil, errFile
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, errFile
	}
	_, err = f.Write(sealed)
	if closeErr := f.Close(); err != nil || closeErr != nil {
		return nil, errFile
	}
	return pub, nil
}

func loadRecord(path string) (record, error) {
	f, err := os.Open(path)
	if err != nil {
		return record{}, errFile
	}
	defer f.Close()
	sealed, err := io.ReadAll(io.LimitReader(f, 8193))
	if err != nil || len(sealed) == 0 || len(sealed) > 8192 {
		return record{}, errFile
	}
	plain, err := dpapi(sealed, false)
	if err != nil {
		return record{}, errFile
	}
	defer clear(plain)
	var r record
	if json.Unmarshal(plain, &r) != nil || len(r.Seed) != ed25519.SeedSize {
		return record{}, errFile
	}
	return r, nil
}

func run(args []string, in io.Reader) ([]byte, error) {
	flags := flag.NewFlagSet("af-stop-witness", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	create := flags.Bool("init", false, "")
	file := flags.String("file", "", "")
	task := flags.String("task", "", "")
	execution := flags.String("execution", "", "")
	last := flags.String("last-seen", "", "")
	if flags.Parse(args) != nil || flags.NArg() != 0 || !filepath.IsAbs(*file) ||
		len(filepath.VolumeName(*file)) != 2 || strings.Contains((*file)[2:], ":") {
		return nil, errors.New("请检查参数并指定本机绝对文件路径")
	}
	if *create {
		b, err := parseBinding(*task, *execution, *last)
		if err != nil || b.LastSeen.After(time.Now()) {
			return nil, errInput
		}
		return initialize(*file, b)
	}
	if flags.NFlag() != 1 {
		return nil, errInput
	}
	r, err := loadRecord(*file)
	if err != nil {
		return nil, err
	}
	defer clear(r.Seed)
	return sign(in, r, time.Now, inspectHost)
}

func main() {
	result, err := run(os.Args[1:], os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Printf("%x\n", result)
}
