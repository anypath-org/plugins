package main

import (
	"bufio"
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"path"
	"strings"
)

// treeEntry is one line of GET …?tree. Unreadable folders are listed with
// Error so a reader does not take their contents as deleted.
type treeEntry struct {
	Path     string `json:"path"`
	Dir      bool   `json:"dir,omitempty"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"` // unix milliseconds
	Error    bool   `json:"error,omitempty"`
}

// tree streams every entry below a folder as JSON lines, paths relative to
// it (a file gives itself, path ""), then {"end":true}: a reader that misses the end line got a cut list.
// Symbolic links, the service's own files and system files are left out.
func (s *Service) tree(w http.ResponseWriter, root *os.Root, t target) {
	fi, err := root.Stat(t.rel)
	if err != nil {
		status(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	out := bufio.NewWriterSize(w, 64<<10)
	enc := json.NewEncoder(out)
	if !fi.IsDir() {
		// A file is its own tree: one entry with an empty path.
		enc.Encode(treeEntry{Size: fi.Size(), Modified: fi.ModTime().UnixMilli()})
		enc.Encode(map[string]bool{"end": true})
		out.Flush()
		return
	}
	n := 0
	fs.WalkDir(root.FS(), t.rel, func(p string, d fs.DirEntry, err error) error {
		if p == t.rel && err == nil {
			return nil
		}
		rel := p
		if t.rel != "." {
			rel = strings.TrimPrefix(p, t.rel+"/")
		}
		if err != nil {
			if d != nil && d.IsDir() && p != t.rel {
				enc.Encode(treeEntry{Path: rel, Dir: true, Error: true})
			}
			return nil
		}
		name := path.Base(p)
		if internal(name) || system(name) || d.Type()&fs.ModeSymlink != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		e := treeEntry{Path: rel, Dir: d.IsDir(), Modified: info.ModTime().UnixMilli()}
		if !e.Dir {
			e.Size = info.Size()
		}
		enc.Encode(e)
		if n++; n%512 == 0 {
			out.Flush()
			http.NewResponseController(w).Flush()
		}
		return nil
	})
	enc.Encode(map[string]bool{"end": true})
	out.Flush()
}
