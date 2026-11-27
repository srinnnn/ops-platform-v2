package logging

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"time"
)

// NewBEESIT opens the Pod's physical directory after postStart publishes its
// collector link. The collector path itself is never created or used for I/O.
func NewBEESIT(ctx context.Context, c Config, podIP string) (*Logger, error) {
	if c.LocalOnly || c.Env != "sit" || c.ProjectName != "rsc-1zu" || c.AppName != "ops-core" {
		return nil, errors.New("LOGGING_MOUNT_INVALID")
	}
	if err := c.Validate("production"); err != nil {
		return nil, err
	}
	ip, err := netip.ParseAddr(podIP)
	if err != nil || ip.Zone() != "" || ip.String() != podIP || ip.IsUnspecified() {
		return nil, errors.New("LOGGING_POD_IP_INVALID")
	}
	target := filepath.Join("/service/mount/app", c.Env, c.ProjectName, c.AppName, podIP)
	wait, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return openPodLogger(wait, c, target)
}

func openPodLogger(ctx context.Context, c Config, target string) (*Logger, error) {
	link := c.Directory()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		st, err := os.Lstat(link)
		if err != nil && !os.IsNotExist(err) {
			return nil, errors.New("LOGGING_DIRECTORY_UNAVAILABLE")
		}
		if err == nil && st.Mode()&os.ModeSymlink != 0 {
			dest, err := os.Readlink(link)
			if err != nil || dest != target {
				return nil, errors.New("LOGGING_MOUNT_INVALID")
			}
			parent := filepath.Dir(link)
			realParent, err := filepath.EvalSymlinks(parent)
			if err != nil || realParent != parent || !realDirectory(target) {
				return nil, errors.New("LOGGING_MOUNT_INVALID")
			}
			// Keep rename on the verified per-Pod mount. The configured archive
			// directory can resolve to the container filesystem in BEE SIT.
			return openLogger(c, target, filepath.Join(target, ".archive"), func(dir string) error {
				if dir == target {
					if !realDirectory(dir) {
						return os.ErrInvalid
					}
					return nil
				}
				return makeDirectory(dir)
			})
		}
		// A base image can contain a directory before the hook replaces it.
		select {
		case <-ctx.Done():
			return nil, errors.New("LOGGING_MOUNT_NOT_READY")
		case <-ticker.C:
		}
	}
}

func realDirectory(dir string) bool {
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil || resolved != dir {
		return false
	}
	st, err := os.Lstat(dir)
	return err == nil && st.IsDir()
}
