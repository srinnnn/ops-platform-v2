//go:build !linux

package core

import "os"

func isNASMount(*os.Root) bool { return false }
