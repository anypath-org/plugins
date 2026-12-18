package main

import (
	"strings"
	"unicode/utf8"
)

// Names valid on Windows, macOS and Linux alike.
var reserved = map[string]bool{"CON": true, "PRN": true, "AUX": true, "NUL": true}

func init() {
	for _, p := range []string{"COM", "LPT"} {
		for i := '1'; i <= '9'; i++ {
			reserved[p+string(i)] = true
		}
	}
}

const (
	trashDir   = ".anypath-trash"
	partSuffix = ".anypath-part"
)

// validName reports whether name can be created on every desktop system.
func validName(name string) bool {
	if name == "" || name == "." || name == ".." || len(name) > 255 || !utf8.ValidString(name) {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`\/:*?"<>|`, r) {
			return false
		}
	}
	if strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") {
		return false
	}
	base, _, _ := strings.Cut(name, ".")
	if reserved[strings.ToUpper(strings.TrimRight(base, " "))] {
		return false
	}
	return !internal(name)
}

// internal names hold the service's own state (trash, uploads, sync
// downloads) and are never listed or reachable through the service.
func internal(name string) bool {
	return strings.HasPrefix(name, ".anypath-") || strings.HasSuffix(name, partSuffix)
}

// system names are written by the operating system and never synced.
func system(name string) bool {
	switch name {
	case ".DS_Store", "Thumbs.db", "desktop.ini":
		return true
	}
	return false
}

func partName(name string) string { return "." + name + partSuffix }
