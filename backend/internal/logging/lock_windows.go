package logging

import (
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
)

func lockDirectory(dir string) (*os.File, error) {
	p := filepath.Join(dir, ".writer.lock")
	if st, e := os.Lstat(p); e == nil && !st.Mode().IsRegular() {
		return nil, os.ErrPermission
	}
	f, e := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	var ov windows.Overlapped
	if e = windows.LockFileEx(windows.Handle(f.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &ov); e != nil {
		_ = f.Close()
		return nil, e
	}
	return f, nil
}
func archiveFile(from, to string) error {
	a, e := windows.UTF16PtrFromString(from)
	if e != nil {
		return e
	}
	b, e := windows.UTF16PtrFromString(to)
	if e != nil {
		return e
	}
	// No REPLACE_EXISTING and no COPY_ALLOWED: same-volume rename only.
	return windows.MoveFileEx(a, b, 0)
}
