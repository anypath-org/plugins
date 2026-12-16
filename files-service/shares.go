package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Share is a folder offered to the account's other devices.
type Share struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Mode string `json:"mode"` // "ro" or "rw"
}

// Store keeps the share list in <data>/shares.json. Commands and the
// settings view write it; the running service rereads it when it changes.
type Store struct {
	file string
	mu   sync.Mutex
	mod  time.Time
	list []Share
}

func NewStore(data string) *Store { return &Store{file: filepath.Join(data, "shares.json")} }

func validShareName(n string) bool {
	return validName(n) && !strings.HasPrefix(n, ".") && len(n) <= 64
}

func check(list []Share) error {
	seen := map[string]bool{}
	for i, s := range list {
		if !validShareName(s.Name) {
			return errors.New("共享名称无效：" + s.Name)
		}
		if seen[strings.ToLower(s.Name)] {
			return errors.New("共享名称重复：" + s.Name)
		}
		seen[strings.ToLower(s.Name)] = true
		if s.Mode == "" {
			list[i].Mode = "ro"
		} else if s.Mode != "ro" && s.Mode != "rw" {
			return errors.New("共享模式只能是只读或读写")
		}
		if !filepath.IsAbs(s.Path) {
			return errors.New("请使用完整路径：" + s.Path)
		}
		if fi, err := os.Stat(s.Path); err != nil || !fi.IsDir() {
			return errors.New("目录不存在：" + s.Path)
		}
	}
	return nil
}

// List returns the current shares, rereading the file when it changed.
func (s *Store) List() []Share {
	s.mu.Lock()
	defer s.mu.Unlock()
	fi, err := os.Stat(s.file)
	if err != nil {
		s.list, s.mod = nil, time.Time{}
		return nil
	}
	if !fi.ModTime().Equal(s.mod) {
		var list []Share
		if b, err := os.ReadFile(s.file); err == nil && json.Unmarshal(b, &list) == nil {
			for i := range list {
				if list[i].Mode != "rw" {
					list[i].Mode = "ro"
				}
			}
			s.list = list
		}
		s.mod = fi.ModTime()
	}
	return append([]Share(nil), s.list...)
}

// Save validates and replaces the share list.
func (s *Store) Save(list []Share) error {
	if list == nil {
		list = []Share{}
	}
	for i := range list {
		if list[i].Path != "" {
			list[i].Path = filepath.Clean(list[i].Path)
		}
	}
	if err := check(list); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.file), 0700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(list, "", " ")
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.file); err != nil {
		return err
	}
	s.mod = time.Time{}
	return nil
}

// Find returns the share with name.
func (s *Store) Find(name string) (Share, bool) {
	for _, sh := range s.List() {
		if sh.Name == name {
			return sh, true
		}
	}
	return Share{}, false
}

// ImportLegacy adds the shares of the former built-in file service as
// read-only, once: the old list is renamed afterwards.
func (s *Store) ImportLegacy(file string) error {
	if file == "" {
		return nil
	}
	b, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var old []struct{ Name, Path string }
	if err := json.Unmarshal(b, &old); err != nil {
		return err
	}
	list := s.List()
	have := map[string]bool{}
	for _, sh := range list {
		have[strings.ToLower(sh.Name)] = true
	}
	for _, o := range old {
		if have[strings.ToLower(o.Name)] || !validShareName(o.Name) || check([]Share{{Name: o.Name, Path: o.Path, Mode: "ro"}}) != nil {
			continue
		}
		list = append(list, Share{Name: o.Name, Path: filepath.Clean(o.Path), Mode: "ro"})
		have[strings.ToLower(o.Name)] = true
	}
	if err := s.Save(list); err != nil {
		return err
	}
	return os.Rename(file, file+".imported")
}
