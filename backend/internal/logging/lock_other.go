//go:build !windows && !linux

package logging

import (
	"errors"
	"os"
)

func lockDirectory(string) (*os.File, error) { return nil, errors.New("LOGGING_PLATFORM_UNSUPPORTED") }
func archiveFile(string, string) error       { return errors.New("LOGGING_PLATFORM_UNSUPPORTED") }
