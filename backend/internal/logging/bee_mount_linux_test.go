package logging

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBeePodMountDuringPostStart(t *testing.T) {
	for _, ip := range []string{"192.0.2.1", "192.0.2.2"} {
		t.Run(ip, func(t *testing.T) {
			t.Parallel()
			c := config(t)
			target := filepath.Join(t.TempDir(), ip)
			if err := os.Mkdir(target, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(c.Directory()), 0700); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			hook := make(chan error, 1)
			go func() {
				time.Sleep(150 * time.Millisecond)
				hook <- os.Symlink(target, c.Directory())
			}()
			l, err := openPodLogger(ctx, c, target)
			if hookErr := <-hook; hookErr != nil {
				t.Fatal(hookErr)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			if err := l.Log(Info, Started, ""); err != nil {
				t.Fatal(err)
			}
			if len(rows(t, filepath.Join(target, "info.log"))) != 1 {
				t.Fatal("missing event on pod volume")
			}
			if _, err := openPodLogger(ctx, c, target); err != errWriterLockHeld {
				t.Fatal("duplicate writer accepted", err)
			}
		})
	}
}

func TestBeePodMountRotatesRetainedLogsAcrossDays(t *testing.T) {
	c := config(t)
	target := filepath.Join(t.TempDir(), "192.0.2.1")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(c.Directory()), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, c.Directory()); err != nil {
		t.Fatal(err)
	}
	active := filepath.Join(target, "info.log")
	previous := []byte("{\"event\":\"stopped\"}\n")
	if err := os.WriteFile(active, previous, 0600); err != nil {
		t.Fatal(err)
	}
	yesterday := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(active, yesterday, yesterday); err != nil {
		t.Fatal(err)
	}
	l, err := openPodLogger(context.Background(), c, target)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	l.clock = func() time.Time { return yesterday.AddDate(0, 0, 3) }
	if err := l.Log(Info, Started, ""); err != nil {
		t.Fatal(err)
	}
	archived, err := filepath.Glob(filepath.Join(target, ".archive", "info.2026-11-20.*.log"))
	if err != nil || len(archived) != 1 {
		t.Fatalf("expected one archive on the Pod volume, got %v (%v)", archived, err)
	}
	contents, err := os.ReadFile(archived[0])
	if err != nil || string(contents) != string(previous) {
		t.Fatalf("archived log did not retain the previous bytes: %v", err)
	}
	if got := rows(t, active); len(got) != 1 || got[0]["event"] != string(Started) {
		t.Fatalf("expected new startup log at the active path, got %v", got)
	}
	if _, err := os.Lstat(c.ArchiveDir); !os.IsNotExist(err) {
		t.Fatalf("unexpected use of the separately configured archive: %v", err)
	}
}

func TestBeePodMountFailures(t *testing.T) {
	for _, tc := range []struct{ setup, code string }{
		{"absent", "LOGGING_MOUNT_NOT_READY"}, {"unreplaced", "LOGGING_MOUNT_NOT_READY"},
		{"other", "LOGGING_MOUNT_INVALID"}, {"redirected", "LOGGING_MOUNT_INVALID"},
		{"linked-file", "LOGGING_FILE_INVALID"}, {"bad-archive", "LOGGING_ARCHIVE_DIRECTORY_UNAVAILABLE"},
	} {
		t.Run(tc.setup, func(t *testing.T) {
			c := config(t)
			base := t.TempDir()
			target := filepath.Join(base, "192.0.2.1")
			require := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			require(os.MkdirAll(filepath.Dir(c.Directory()), 0700))
			if tc.setup == "redirected" {
				require(os.Symlink(base, target))
			} else {
				require(os.Mkdir(target, 0700))
			}
			switch tc.setup {
			case "absent":
			case "unreplaced":
				require(os.Mkdir(c.Directory(), 0700))
			case "other":
				require(os.Symlink(base, c.Directory()))
			default:
				require(os.Symlink(target, c.Directory()))
			}
			if tc.setup == "linked-file" {
				require(os.Symlink(filepath.Join(base, "outside"), filepath.Join(target, "info.log")))
			}
			if tc.setup == "bad-archive" {
				require(os.Symlink(base, filepath.Join(target, ".archive")))
			}
			ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
			defer cancel()
			l, err := openPodLogger(ctx, c, target)
			if l != nil || err == nil || err.Error() != tc.code {
				t.Fatalf("expected %s, got %v", tc.code, err)
			}
			if tc.setup == "absent" {
				if _, err := os.Lstat(c.Directory()); !os.IsNotExist(err) {
					t.Fatal("logger created the collector path")
				}
			}
		})
	}
}
