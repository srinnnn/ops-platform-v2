package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestRebuildToolkit(t *testing.T) {
	base := []byte("existing-toolkit-bytes")
	target := []byte("toolkit/new/existing")
	baseSHA, targetSHA := fmt.Sprintf("%x", sha256.Sum256(base)), fmt.Sprintf("%x", sha256.Sum256(target))
	valid := recipe{BaseSHA: baseSHA, TargetSHA: targetSHA, Size: int64(len(target)), Segments: []segment{
		{Source: "base", Offset: 9, Size: 7},
		{Source: "delta", Offset: 0, Size: 5},
		{Source: "base", Offset: 0, Size: 8},
	}}
	for _, name := range []string{"exact", "wrong base", "wrong delta", "outside base", "unused delta"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			out := filepath.Join(root, "reconstructed")
			if err := os.Mkdir(out, 0700); err != nil {
				t.Fatal(err)
			}
			put := func(leaf string, data []byte) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, leaf), data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			plan := valid
			plan.Segments = append([]segment(nil), valid.Segments...)
			baseData, delta := base, []byte("/new/")
			switch name {
			case "wrong base":
				baseData = []byte("different predecessor")
			case "wrong delta":
				delta = []byte("/bad/")
			case "outside base":
				plan.Segments[0].Offset = int64(len(base))
			case "unused delta":
				delta = []byte("/new/trailing")
			}
			put(baseSHA+".zip", baseData)
			put(targetSHA+".delta", delta)
			encoded, err := json.Marshal(plan)
			if err != nil {
				t.Fatal(err)
			}
			put(targetSHA+".json", encoded)
			recipeFile := filepath.Join(root, targetSHA+".json")
			err = rebuild(recipeFile, root, out)
			if name == "exact" {
				if err != nil {
					t.Fatal(err)
				}
				if err := rebuild(recipeFile, root, out); err == nil {
					t.Fatal("rebuild overwrote an existing destination")
				}
				got, err := os.ReadFile(filepath.Join(out, targetSHA+".zip"))
				if err != nil || string(got) != string(target) {
					t.Fatalf("wrong reconstructed bytes %q, %v", got, err)
				}
				return
			}
			files, dirErr := os.ReadDir(out)
			if err == nil || dirErr != nil || len(files) != 0 {
				t.Fatalf("unsafe candidate survived: rebuild error %v, directory %v %v", err, files, dirErr)
			}
		})
	}
}
