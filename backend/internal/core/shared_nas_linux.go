package core

import (
	"os"

	"golang.org/x/sys/unix"
)

func isNASMount(root *os.Root) bool {
	directory, err := root.Open(".")
	if err != nil {
		return false
	}
	defer directory.Close()
	var stat unix.Statfs_t
	return unix.Fstatfs(int(directory.Fd()), &stat) == nil && stat.Type == unix.NFS_SUPER_MAGIC
}
