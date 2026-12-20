package main

import (
	"os"
	"path/filepath"
)

// at is the place of a slash path inside a local folder.
func at(root, rel string) string { return filepath.Join(root, filepath.FromSlash(rel)) }

// legacyTrash is where versions before 1.4.0 put the local files a
// mirroring task replaced or took away. There is no trash any more: those
// files are deleted for good.
const legacyTrash = ".anypath-trash"

// cleanLegacy removes the trash of earlier versions from the task folders.
func cleanLegacy(tasks []Task) {
	for _, t := range tasks {
		os.RemoveAll(filepath.Join(t.Local, legacyTrash))
	}
}
