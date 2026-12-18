package main

import (
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// scanner keeps a snapshot of a folder tree and reports what differs when
// a folder is read again. macOS uses it with kqueue: folder events tell
// which folder to read again; changes inside files (no folder event) are
// found by reading everything again every few seconds.
type scanner struct {
	root     string
	children map[string]map[string]scanned // folder → name → entry
	report   func(string)
	// watch and unwatch follow the folders of the tree; watch may fail
	// (too many folders), which ends the scan.
	watch   func(rel string) error
	unwatch func(rel string)
}

type scanned struct {
	dir      bool
	size     int64
	modified time.Time
}

func newScanner(root string, report func(string)) *scanner {
	return &scanner{root: root, children: map[string]map[string]scanned{}, report: report,
		watch: func(string) error { return nil }, unwatch: func(string) {}}
}

// list reads one folder; ok is false when it cannot be read.
func (s *scanner) list(rel string) (map[string]scanned, bool) {
	ents, err := os.ReadDir(filepath.Join(s.root, filepath.FromSlash(rel)))
	if err != nil {
		return nil, false
	}
	out := map[string]scanned{}
	for _, e := range ents {
		name := e.Name()
		if internal(name) || system(name) || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		fi, err := e.Info()
		if err != nil {
			continue
		}
		v := scanned{dir: fi.IsDir(), modified: fi.ModTime()}
		if !v.dir {
			v.size = fi.Size()
		}
		out[name] = v
	}
	return out, true
}

// add takes a folder and everything below it into the snapshot without
// reporting.
func (s *scanner) add(rel string) error {
	if err := s.watch(rel); err != nil {
		return err
	}
	now, ok := s.list(rel)
	if !ok {
		now = map[string]scanned{}
	}
	s.children[rel] = now
	for name, v := range now {
		if v.dir {
			if err := s.add(path.Join(rel, name)); err != nil {
				return err
			}
		}
	}
	return nil
}

// drop forgets a folder and everything below it.
func (s *scanner) drop(rel string) {
	for d := range s.children {
		if d == rel || strings.HasPrefix(d, rel+"/") {
			delete(s.children, d)
			s.unwatch(d)
		}
	}
}

// diff reads a known folder again and reports what changed in it.
func (s *scanner) diff(rel string) error {
	old, known := s.children[rel]
	if !known {
		return nil
	}
	now, ok := s.list(rel)
	if !ok {
		if rel == "." {
			return nil // the share itself is gone: readers find out themselves
		}
		// Gone or unreadable: the parent's read reports it.
		return s.diff(path.Dir(rel))
	}
	s.children[rel] = now
	for name, was := range old {
		p := path.Join(rel, name)
		if is, ok := now[name]; !ok || is.dir != was.dir {
			if was.dir {
				s.drop(p)
			}
			if !ok {
				s.report(p)
			}
		}
	}
	for name, is := range now {
		p := path.Join(rel, name)
		was, ok := old[name]
		switch {
		case !ok || was.dir != is.dir:
			s.report(p)
			if is.dir {
				if err := s.add(p); err != nil {
					return err
				}
			}
		case !is.dir && (was.size != is.size || !was.modified.Equal(is.modified)):
			s.report(p)
		}
	}
	return nil
}

// all reads every known folder again; it returns how long that took.
func (s *scanner) all() (time.Duration, error) {
	start := time.Now()
	dirs := make([]string, 0, len(s.children))
	for d := range s.children {
		dirs = append(dirs, d)
	}
	for _, d := range dirs {
		if err := s.diff(d); err != nil {
			return 0, err
		}
	}
	return time.Since(start), nil
}

// rescanEvery is how long to wait between full reads: ten times what one
// takes, between 3 seconds and a minute.
func rescanEvery(took time.Duration) time.Duration {
	return min(max(10*took, 3*time.Second), time.Minute)
}
