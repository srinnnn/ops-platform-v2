// Rebuild a pinned toolkit ZIP from a checked predecessor and a small byte overlay.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

const maxZIPSize = 128 << 20
const maxRecipeSize = 128 << 10

var shaPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

type segment struct {
	Source string `json:"source"`
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
}

type recipe struct {
	BaseSHA   string    `json:"base_sha256"`
	TargetSHA string    `json:"target_sha256"`
	Size      int64     `json:"target_size"`
	Segments  []segment `json:"segments"`
}

func openInput(path string, limit int64) (*os.File, int64, error) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > limit {
		return nil, 0, errors.New("TOOLKIT_BUILD_INVALID_INPUT")
	}
	file, err := os.Open(path)
	return file, info.Size(), err
}

func readRecipe(path string) (recipe, error) {
	var plan recipe
	file, _, err := openInput(path, maxRecipeSize)
	if err != nil {
		return plan, err
	}
	defer file.Close()
	decoder := json.NewDecoder(io.LimitReader(file, maxRecipeSize+1))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&plan); err != nil || decoder.Decode(new(any)) != io.EOF ||
		!shaPattern.MatchString(plan.BaseSHA) || !shaPattern.MatchString(plan.TargetSHA) ||
		plan.BaseSHA == plan.TargetSHA || filepath.Base(path) != plan.TargetSHA+".json" ||
		plan.Size <= 0 || plan.Size > maxZIPSize || len(plan.Segments) == 0 {
		return plan, errors.New("TOOLKIT_BUILD_INVALID_RECIPE")
	}
	return plan, nil
}

func rebuild(planPath, baseDir, dest string) error {
	plan, err := readRecipe(planPath)
	if err != nil {
		return err
	}
	base, baseSize, err := openInput(filepath.Join(baseDir, plan.BaseSHA+".zip"), maxZIPSize)
	if err != nil {
		return err
	}
	defer base.Close()
	hash := sha256.New()
	if n, err := io.Copy(hash, base); err != nil || n != baseSize || hex.EncodeToString(hash.Sum(nil)) != plan.BaseSHA {
		return errors.New("TOOLKIT_BUILD_BASE_MISMATCH")
	}
	delta, deltaSize, err := openInput(filepath.Join(filepath.Dir(planPath), plan.TargetSHA+".delta"), maxZIPSize)
	if err != nil {
		return err
	}
	defer delta.Close()
	file, err := os.CreateTemp(dest, ".toolkit-*.zip")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	hash.Reset()
	writer := io.MultiWriter(file, hash)
	var written, deltaUsed int64
	for _, item := range plan.Segments {
		source, size := base, baseSize
		switch item.Source {
		case "base":
		case "delta":
			if item.Offset != deltaUsed {
				return errors.New("TOOLKIT_BUILD_INVALID_SEGMENT")
			}
			source, size = delta, deltaSize
		default:
			return errors.New("TOOLKIT_BUILD_INVALID_SEGMENT")
		}
		if item.Offset < 0 || item.Offset > size || item.Size <= 0 || item.Size > size-item.Offset || item.Size > plan.Size-written {
			return errors.New("TOOLKIT_BUILD_INVALID_SEGMENT")
		}
		count, err := io.Copy(writer, io.NewSectionReader(source, item.Offset, item.Size))
		if err != nil || count != item.Size {
			return errors.New("TOOLKIT_BUILD_COPY_FAILED")
		}
		written += count
		if item.Source == "delta" {
			deltaUsed += count
		}
	}
	if written != plan.Size || deltaUsed != deltaSize || hex.EncodeToString(hash.Sum(nil)) != plan.TargetSHA {
		return errors.New("TOOLKIT_BUILD_TARGET_MISMATCH")
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Link(file.Name(), filepath.Join(dest, plan.TargetSHA+".zip"))
}

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: rebuild-toolkit recipe.json predecessor-directory output-directory")
		os.Exit(2)
	}
	if err := rebuild(os.Args[1], os.Args[2], os.Args[3]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
