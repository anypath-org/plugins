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
	"slices"
	"strings"
	"time"
)

// Local files a mirroring task replaces or takes away move into
// <folder>/.anypath-trash/<id>/item with meta.json naming where they were,
// the form the trash of 文件 has.
const (
	trashDir  = ".anypath-trash"
	trashKeep = 30 * 24 * time.Hour
)

type trashMeta struct {
	Path    string `json:"path"`
	Deleted int64  `json:"deleted"` // unix milliseconds
}

type trashItem struct {
	Task    string `json:"task"`
	ID      string `json:"id"`
	Local   string `json:"local"`
	Path    string `json:"path"`
	Deleted int64  `json:"deleted"`
	Size    int64  `json:"size"`
}

// at is the place of a slash path inside a local folder.
func at(root, rel string) string { return filepath.Join(root, filepath.FromSlash(rel)) }

func toTrash(root, rel string, now time.Time) error {
	b := make([]byte, 4)
	rand.Read(b)
	dir := filepath.Join(root, trashDir, fmt.Sprintf("%d-%s", now.UnixMilli(), hex.EncodeToString(b)))
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	meta, _ := json.Marshal(trashMeta{Path: rel, Deleted: now.UnixMilli()})
	err := os.WriteFile(filepath.Join(dir, "meta.json"), meta, 0600)
	if err == nil {
		err = os.Rename(at(root, rel), filepath.Join(dir, "item"))
	}
	if err != nil {
		os.RemoveAll(dir)
	}
	return err
}

func readMeta(root, id string) (m trashMeta, err error) {
	b, err := os.ReadFile(filepath.Join(root, trashDir, id, "meta.json"))
	if err != nil {
		return m, err
	}
	return m, json.Unmarshal(b, &m)
}

func trashIDs(root string) []string {
	list, _ := os.ReadDir(filepath.Join(root, trashDir))
	out := []string{}
	for _, e := range list {
		out = append(out, e.Name())
	}
	return out
}

// trash lists what the tasks put aside, newest first.
func trash(tasks []Task) []trashItem {
	out := []trashItem{}
	for _, t := range tasks {
		for _, id := range trashIDs(t.Local) {
			m, err := readMeta(t.Local, id)
			if err != nil {
				continue
			}
			item := trashItem{Task: t.ID, ID: id, Local: t.Local, Path: m.Path, Deleted: m.Deleted}
			if fi, err := os.Lstat(filepath.Join(t.Local, trashDir, id, "item")); err == nil {
				item.Size = fi.Size()
			}
			out = append(out, item)
		}
	}
	slices.SortFunc(out, func(a, b trashItem) int { return int(b.Deleted - a.Deleted) })
	return out
}

// restore puts an item back where it was.
func restore(root, id string) error {
	gone := errors.New("回收站中没有这一项")
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, `/\`) {
		return gone
	}
	m, err := readMeta(root, id)
	if err != nil {
		return gone
	}
	rel, ok := inside(m.Path)
	if !ok || rel == "" {
		return gone
	}
	if _, err := os.Lstat(at(root, rel)); err == nil {
		return errors.New("原位置已有同名文件，请先移走后再还原")
	}
	if err := os.MkdirAll(at(root, path.Dir(rel)), 0755); err != nil {
		return err
	}
	dir := filepath.Join(root, trashDir, id)
	if err := os.Rename(filepath.Join(dir, "item"), at(root, rel)); err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

// cleanTrash removes what is older than 30 days.
func cleanTrash(tasks []Task, now time.Time) {
	for _, t := range tasks {
		for _, id := range trashIDs(t.Local) {
			if m, err := readMeta(t.Local, id); err == nil && now.Sub(time.UnixMilli(m.Deleted)) > trashKeep {
				os.RemoveAll(filepath.Join(t.Local, trashDir, id))
			}
		}
	}
}
