package main

import (
	"os"
	"path/filepath"
	"time"
)

// Unfinished uploads are removed after 7 days. Deleted and overwritten
// files are gone for good: there is no trash.
const partKeep = 7 * 24 * time.Hour

// legacyTrash is where versions before 2.3.0 kept deleted files.
const legacyTrash = ".anypath-trash"

// folders lists the shares and sync folders, each once.
func (s *Service) folders() []string {
	var out []string
	seen := map[string]bool{}
	add := func(p string) {
		if p = filepath.Clean(p); !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	for _, sh := range s.store.List() {
		add(sh.Path)
	}
	for _, t := range s.syncs.tasks.List() {
		add(t.Local)
	}
	return out
}

// Clean removes uploads left for 7 days and the trash of earlier versions.
func (s *Service) Clean() {
	for _, dir := range s.folders() {
		if root, err := os.OpenRoot(dir); err == nil {
			root.RemoveAll(legacyTrash)
			root.Close()
		}
	}
	s.parts.clean(s, s.now())
}
