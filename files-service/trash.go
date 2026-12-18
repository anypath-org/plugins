package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Deleted and overwritten items move into <share>/.anypath-trash/<id>/item
// on the same volume, with meta.json naming where they were. Only this
// device lists and restores them.
type trashMeta struct {
	Path    string `json:"path"`
	From    string `json:"from,omitempty"`
	Deleted int64  `json:"deleted"` // unix milliseconds
}

// TrashItem is one entry shown in the settings view.
type TrashItem struct {
	ID      string `json:"id"` // <share>/<entry>
	Share   string `json:"share"`
	Sync    string `json:"sync,omitempty"` // the sync task, for a sync folder
	Path    string `json:"path"`
	From    string `json:"from,omitempty"`
	Deleted int64  `json:"deleted"`
	Dir     bool   `json:"dir"`
	Size    int64  `json:"size"`
}

const (
	trashKeep = 30 * 24 * time.Hour
	partKeep  = 7 * 24 * time.Hour
)

func entryID(now time.Time) string {
	b := make([]byte, 4)
	rand.Read(b)
	return fmt.Sprintf("%d-%s", now.UnixMilli(), hex.EncodeToString(b))
}

// toTrash moves rel inside root into the trash.
func toTrash(root *os.Root, rel, from string, now time.Time) error {
	id := entryID(now)
	dir := trashDir + "/" + id
	if err := root.MkdirAll(dir, 0700); err != nil {
		return err
	}
	b, _ := json.Marshal(trashMeta{Path: rel, From: from, Deleted: now.UnixMilli()})
	if err := root.WriteFile(dir+"/meta.json", b, 0600); err != nil {
		root.RemoveAll(dir)
		return err
	}
	if err := root.Rename(rel, dir+"/item"); err != nil {
		root.RemoveAll(dir)
		return err
	}
	return nil
}

func trashEntries(root *os.Root) []string {
	d, err := root.Open(trashDir)
	if err != nil {
		return nil
	}
	defer d.Close()
	names, _ := d.Readdirnames(-1)
	sort.Strings(names)
	return names
}

func readMeta(root *os.Root, entry string) (trashMeta, error) {
	var m trashMeta
	b, err := root.ReadFile(trashDir + "/" + entry + "/meta.json")
	if err != nil {
		return m, err
	}
	return m, json.Unmarshal(b, &m)
}

// trashRoot is a folder with a trash: a share, or a sync folder (key
// "sync:<task>").
type trashRoot struct {
	key, name, sync, path string
}

// trashRoots lists the shares and sync folders; a sync folder that is a
// share itself counts once.
func (s *Service) trashRoots() []trashRoot {
	var out []trashRoot
	seen := map[string]bool{}
	for _, sh := range s.store.List() {
		out = append(out, trashRoot{key: sh.Name, name: sh.Name, path: sh.Path})
		seen[filepath.Clean(sh.Path)] = true
	}
	for _, t := range s.syncs.tasks.List() {
		if !seen[filepath.Clean(t.Local)] {
			out = append(out, trashRoot{key: "sync:" + t.ID, name: filepath.Base(t.Local), sync: t.ID, path: t.Local})
		}
	}
	return out
}

// Trash lists the trash of every share and sync folder, newest first.
func (s *Service) Trash() []TrashItem {
	out := []TrashItem{}
	for _, tr := range s.trashRoots() {
		root, err := os.OpenRoot(tr.path)
		if err != nil {
			continue
		}
		for _, e := range trashEntries(root) {
			m, err := readMeta(root, e)
			if err != nil {
				continue
			}
			item := TrashItem{ID: tr.key + "/" + e, Share: tr.name, Sync: tr.sync, Path: m.Path, From: m.From, Deleted: m.Deleted}
			if fi, err := root.Lstat(trashDir + "/" + e + "/item"); err == nil {
				item.Dir, item.Size = fi.IsDir(), fi.Size()
			}
			out = append(out, item)
		}
		root.Close()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Deleted > out[j].Deleted })
	return out
}

var (
	errNoEntry = errors.New("回收站中没有这一项")
	errTaken   = errors.New("原位置已有同名文件，请先移走后再还原")
)

// Restore puts a trash entry back where it was.
func (s *Service) Restore(id string) error {
	share, entry, ok := strings.Cut(id, "/")
	if !ok || strings.ContainsAny(entry, `/\`) || entry == "" || entry == "." || entry == ".." {
		return errNoEntry
	}
	dir := ""
	for _, tr := range s.trashRoots() {
		if tr.key == share {
			dir = tr.path
		}
	}
	if dir == "" {
		return errNoEntry
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	m, err := readMeta(root, entry)
	if err != nil {
		return errNoEntry
	}
	if _, err := root.Lstat(m.Path); err == nil {
		return errTaken
	}
	if dir := path.Dir(m.Path); dir != "." {
		if err := root.MkdirAll(dir, 0755); err != nil {
			return err
		}
	}
	if err := root.Rename(trashDir+"/"+entry+"/item", m.Path); err != nil {
		return err
	}
	return root.RemoveAll(trashDir + "/" + entry)
}

// Clean removes trash older than 30 days and uploads left for 7 days.
func (s *Service) Clean() {
	now := s.now()
	for _, tr := range s.trashRoots() {
		root, err := os.OpenRoot(tr.path)
		if err != nil {
			continue
		}
		for _, e := range trashEntries(root) {
			m, err := readMeta(root, e)
			if err != nil || now.Sub(time.UnixMilli(m.Deleted)) > trashKeep {
				root.RemoveAll(trashDir + "/" + e)
			}
		}
		root.Close()
	}
	s.parts.clean(s, now)
}
