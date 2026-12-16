package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"github.com/srinnnn/ops-core/internal/afwitness"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

var (
	clock  = time.Date(2025, 1, 3, 4, 5, 6, 0, time.UTC)
	sample = record{
		binding{strings.Repeat("a", 32), strings.Repeat("b", 32), clock.Add(-time.Hour)},
		bytes.Repeat([]byte{42}, ed25519.SeedSize),
	}
	boot      = bootEvidence{clock.Add(-30 * time.Minute), clock.Add(-30*time.Minute + time.Second)}
	hash      = sha512.Sum512([]byte("synthetic test challenge"))
	digest    = hex.EncodeToString(hash[:])
	challenge = `{"task_id":"` + sample.Task + `","execution_id":"` + sample.Execution + `","last_seen":"2025-01-03T03:05:06Z","observed_at":"2025-01-03T04:04:06.000000000Z","stop_digest":"` + digest + `"}`
)

func TestWitnessSignature(t *testing.T) {
	sig, err := sign(strings.NewReader(challenge), sample, func() time.Time { return clock }, func(b binding) (bootEvidence, error) {
		if b != sample.binding {
			t.Fatal("unexpected host query")
		}
		return boot, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	pub := ed25519.NewKeyFromSeed(sample.Seed).Public().(ed25519.PublicKey)
	bound := sha512.Sum512(afwitness.BoundMessage(sample.Task, sample.Execution, sample.LastSeen, clock.Add(-time.Minute), hash[:]))
	if len(sig) != 64 || ed25519.VerifyWithOptions(pub, bound[:], sig, &ed25519.Options{Hash: crypto.SHA512, Context: "ops.af.stop.v1"}) != nil {
		t.Fatal("bad signature")
	}
}

func TestStrictInput(t *testing.T) {
	replace := func(old, new string) string { return strings.Replace(challenge, old, new, 1) }
	for name, input := range map[string]string{
		"task":          replace(sample.Task, sample.Execution),
		"execution":     replace(sample.Execution, sample.Task),
		"last":          replace("03:05", "03:04"),
		"offset":        replace("06Z", "06+08:00"),
		"missing":       replace(`"task_id":"`+sample.Task+`",`, ""),
		"extra":         replace("{", `{"extra":"value",`),
		"duplicate":     replace("{", `{"task_id":"`+sample.Task+`",`),
		"case":          replace("execution_id", "Execution_ID"),
		"null":          replace(`"`+digest+`"`, "null"),
		"digest case":   replace(digest, strings.ToUpper(digest)),
		"digest length": replace(digest, digest[2:]),
		"no zone":       replace(".000000000Z", ""),
		"too precise":   replace(".000000000Z", ".0000000000Z"),
		"trailing":      challenge + "{}",
		"oversize":      challenge + strings.Repeat(" ", 2048),
	} {
		if _, _, err := readChallenge(strings.NewReader(input), sample.binding); err == nil {
			t.Error(name)
		}
	}
}

func TestRefuseUnprovenStop(t *testing.T) {
	observed := clock.Add(-time.Minute)
	for _, tc := range []struct {
		name       string
		evidence   bootEvidence
		err        error
		start, end time.Time
	}{
		{"process or query failed", boot, errHost, clock, clock},
		{"prior kernel", bootEvidence{sample.LastSeen, boot.full}, nil, clock, clock},
		{"prior event", bootEvidence{sample.LastSeen.Add(time.Second), sample.LastSeen}, nil, clock, clock},
		{"boot too late", bootEvidence{observed, observed}, nil, clock, clock},
		{"event too late", bootEvidence{observed.Add(-time.Second), observed}, nil, clock, clock},
		{"unrelated event", bootEvidence{boot.kernel, boot.kernel.Add(3 * time.Minute)}, nil, clock, clock},
		{"future", boot, nil, observed.Add(-time.Nanosecond), clock},
		{"stale", boot, nil, clock.Add(61 * time.Second), clock.Add(61 * time.Second)},
		{"expired during check", boot, nil, clock, clock.Add(61 * time.Second)},
	} {
		now := tc.start
		sig, err := sign(strings.NewReader(challenge), sample, func() time.Time { return now }, func(binding) (bootEvidence, error) {
			now = tc.end
			return tc.evidence, tc.err
		})
		if err == nil || sig != nil {
			t.Error(tc.name)
		}
	}
}

func TestDPAPISyntheticRecord(t *testing.T) {
	data, err := json.Marshal(sample)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := dpapi(data, true)
	if err != nil || bytes.Contains(sealed, data) {
		t.Fatal("DPAPI protection failed")
	}
	plain, err := dpapi(sealed, false)
	if err != nil || !bytes.Equal(plain, data) {
		t.Fatal("DPAPI read failed")
	}
	path := filepath.Join(t.TempDir(), "sample")
	if err := os.WriteFile(path, sealed, 0600); err != nil {
		t.Fatal(err)
	}
	got, err := loadRecord(path)
	if err != nil || got.binding != sample.binding || !bytes.Equal(got.Seed, sample.Seed) {
		t.Fatal("record changed during DPAPI round trip")
	}
	sealed[len(sealed)-1] ^= 1
	if _, err := dpapi(sealed, false); err == nil {
		t.Fatal("corrupt record accepted")
	}
}

// Replace both Windows query names before launching PowerShell so a test
// can never read the machine's real process list or event history.
func TestSyntheticWindowsQuery(t *testing.T) {
	const mocks = `
function Read-SyntheticCim($ClassName, $Property) {
    if ($ClassName -eq 'Win32_OperatingSystem') {
        return [pscustomobject]@{LastBootUpTime = [datetime]::Parse('2025-01-03T03:35:06Z')}
    }
    [pscustomobject]@{Name='powershell.exe'; ProcessId=$PID; CommandLine='test'}
    [pscustomobject]@{Name='python.exe'; ProcessId=42; CommandLine=$env:SAMPLE_LINE}
}
function Read-SyntheticEvent($FilterHashtable) {
    $e = [pscustomobject]@{TimeCreated = [datetime]::Parse('2025-01-03T03:35:07Z')}
    $e | Add-Member -MemberType ScriptMethod -Name ToXml -Value {
        '<Event><EventData><Data Name="BootType">'+$env:SAMPLE_BOOT+'</Data></EventData></Event>'
    }
    return $e
}
`
	script := strings.NewReplacer("Get-CimInstance", "Read-SyntheticCim", "Get-WinEvent", "Read-SyntheticEvent").Replace(inspectionScript)
	system, err := windows.GetSystemDirectory()
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(system, "WindowsPowerShell", "v1.0")
	for _, tc := range []struct {
		name, bootType, line string
		code                 int
	}{
		{"full", "0x0", "other", 0},
		{"fast", "0x1", "other", 1},
		{"task", "0", "--review-url task_id=%61" + sample.Task[1:], 2},
		{"execution", "0", strings.ToUpper(sample.Execution), 2},
		{"hidden", "0", "", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, filepath.Join(home, "powershell.exe"), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", mocks+script)
			cmd.Env = append(os.Environ(), "PSModulePath="+filepath.Join(home, "Modules"), "SAMPLE_BOOT="+tc.bootType, "SAMPLE_LINE="+tc.line)
			cmd.Stdin = strings.NewReader(sample.Task + "\n" + sample.Execution + "\n")
			output, err := cmd.CombinedOutput()
			if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != tc.code {
				t.Fatalf("query result %v %s", err, output)
			}
			expected := ""
			if tc.code == 0 {
				expected = "2025-01-03T03:35:06.0000000Z 2025-01-03T03:35:07.0000000Z"
			}
			if strings.Join(strings.Fields(string(output)), " ") != expected {
				t.Fatalf("unexpected output %q", output)
			}
		})
	}
}
func TestNoOverwrite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "existing")
	if err := os.WriteFile(path, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := initialize(path, sample.binding); err == nil {
		t.Fatal("accepted existing file")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "preserve" {
		t.Fatal("existing file changed")
	}
}
