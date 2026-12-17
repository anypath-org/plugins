package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Drive is one configured remote. Everything that describes the account or
// the server is in Sealed.
type Drive struct {
	// ID names the rclone remote. A changed account gets a new ID, so a
	// connection still open for the old one cannot write into it.
	ID     string `json:"id"`
	Name   string `json:"name"`
	Type   string `json:"type"`
	Mode   string `json:"mode"` // "ro" or "rw"
	Direct bool   `json:"direct,omitempty"`
	Sealed string `json:"sealed"`
}

// rootKey is the option holding the folder a drive starts in. It is ours,
// not rclone's.
const rootKey = "anypath_root"

// Store keeps the drives in <data>/drives.json and is the config storage
// of rclone: backends read options from it and write refreshed tokens back.
// Commands write the file too; it is reread when it changes.
type Store struct {
	data  string
	file  string
	proxy func(Drive, map[string]string) string

	mu    sync.Mutex
	vault *vault
	mod   time.Time
	size  int64
	list  []Drive
	trial map[string]trial // being verified, not saved yet
}

type trial struct {
	drive   Drive
	options map[string]string
}

func NewStore(data string) *Store {
	return &Store{data: data, file: filepath.Join(data, "drives.json"), trial: map[string]trial{},
		proxy: func(Drive, map[string]string) string { return "" }}
}

func newID() string {
	b := make([]byte, 12)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func validDriveName(n string) bool {
	return validName(n) && !strings.HasPrefix(n, ".") && len(n) <= 64
}

// read refreshes list from disk. The caller holds mu.
func (s *Store) read() error {
	fi, err := os.Stat(s.file)
	if errors.Is(err, os.ErrNotExist) {
		s.list, s.mod, s.size = nil, time.Time{}, 0
		return nil
	}
	if err != nil {
		return err
	}
	if fi.ModTime().Equal(s.mod) && fi.Size() == s.size {
		return nil
	}
	b, err := os.ReadFile(s.file)
	if err != nil {
		return err
	}
	var list []Drive
	if json.Unmarshal(b, &list) != nil {
		return errors.New("网盘列表已损坏：" + s.file)
	}
	s.list, s.mod, s.size = list, fi.ModTime(), fi.Size()
	return nil
}

// write saves list. The caller holds mu.
func (s *Store) write(list []Drive) error {
	if list == nil {
		list = []Drive{}
	}
	b, _ := json.MarshalIndent(list, "", " ")
	if err := os.MkdirAll(s.data, 0700); err != nil {
		return err
	}
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.file); err != nil {
		return err
	}
	s.mod = time.Time{}
	return s.read()
}

// unlocked returns the vault. The caller holds mu and has called read.
func (s *Store) unlocked() (*vault, error) {
	if s.vault == nil {
		v, err := openVault(s.data, len(s.list) == 0)
		if err != nil {
			return nil, err
		}
		s.vault = v
	}
	return s.vault, nil
}

// List returns the saved drives.
func (s *Store) List() ([]Drive, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.read()
	return append([]Drive(nil), s.list...), err
}

func (s *Store) index(match func(Drive) bool) int {
	for i, d := range s.list {
		if match(d) {
			return i
		}
	}
	return -1
}

// Find returns the drive with name.
func (s *Store) Find(name string) (Drive, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.read() != nil {
		return Drive{}, false
	}
	if i := s.index(func(d Drive) bool { return d.Name == name }); i >= 0 {
		return s.list[i], true
	}
	return Drive{}, false
}

// Options returns the options of a saved drive or one being verified.
func (s *Store) Options(id string) (Drive, map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.options(id)
}

var errNoDrive = errors.New("没有这个网盘")

func (s *Store) options(id string) (Drive, map[string]string, error) {
	if t, ok := s.trial[id]; ok {
		return t.drive, maps.Clone(t.options), nil
	}
	if err := s.read(); err != nil {
		return Drive{}, nil, err
	}
	i := s.index(func(d Drive) bool { return d.ID == id })
	if i < 0 {
		return Drive{}, nil, errNoDrive
	}
	v, err := s.unlocked()
	if err != nil {
		return Drive{}, nil, err
	}
	o, err := v.open(id, s.list[i].Sealed)
	return s.list[i], o, err
}

// Try makes d available to rclone under a new ID without saving it.
func (s *Store) Try(d Drive, options map[string]string) Drive {
	s.mu.Lock()
	defer s.mu.Unlock()
	d.ID = newID()
	s.trial[d.ID] = trial{d, options}
	return d
}

// Drop forgets a drive made available by Try.
func (s *Store) Drop(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.trial, id)
}

// Keep saves a drive made available by Try, in place of the drive old if
// it names one.
func (s *Store) Keep(id, old string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.trial[id]
	if !ok {
		return errNoDrive
	}
	if err := s.read(); err != nil {
		return err
	}
	if err := s.free(t.drive.Name, old); err != nil {
		return err
	}
	v, err := s.unlocked()
	if err != nil {
		return err
	}
	t.drive.Sealed = v.seal(id, t.options)
	list := append([]Drive(nil), s.list...)
	if old == "" {
		list = append(list, t.drive)
	} else if i := s.index(func(d Drive) bool { return d.ID == old }); i >= 0 {
		list[i] = t.drive
	} else {
		return errNoDrive
	}
	if err := s.write(list); err != nil {
		return err
	}
	delete(s.trial, id)
	return nil
}

// free reports whether a drive may be called name; except is the ID of the
// drive being changed. The caller holds mu.
func (s *Store) free(name, except string) error {
	if !validDriveName(name) {
		return errors.New("名称无效：不能为空，不能以点开头，也不能含有 \\ / : * ? \" < > | 等字符")
	}
	if s.index(func(d Drive) bool { return d.ID != except && strings.EqualFold(d.Name, name) }) >= 0 {
		return errors.New("已有同名网盘")
	}
	return nil
}

// Available checks a name before a drive is verified.
func (s *Store) Available(name, except string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.read(); err != nil {
		return err
	}
	return s.free(name, except)
}

// Edit changes name and mode, which need no new connection.
func (s *Store) Edit(id, name, mode string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.read(); err != nil {
		return err
	}
	if err := s.free(name, id); err != nil {
		return err
	}
	if mode != "ro" && mode != "rw" {
		return errors.New("读写方式只能是只读或读写")
	}
	list := append([]Drive(nil), s.list...)
	i := s.index(func(d Drive) bool { return d.ID == id })
	if i < 0 {
		return errNoDrive
	}
	list[i].Name, list[i].Mode = name, mode
	return s.write(list)
}

// Remove deletes a drive and its account data from this computer.
func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.read(); err != nil {
		return err
	}
	i := s.index(func(d Drive) bool { return d.ID == id })
	if i < 0 {
		return errNoDrive
	}
	list := append([]Drive(nil), s.list...)
	list = append(list[:i], list[i+1:]...)
	if len(list) == 0 {
		s.vault = nil // a lost key no longer matters
	}
	return s.write(list)
}

// ---- config.Storage ----

func (s *Store) GetSectionList() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.read()
	out := []string{}
	for _, d := range s.list {
		out = append(out, d.ID)
	}
	for id := range s.trial {
		out = append(out, id)
	}
	return out
}

func (s *Store) HasSection(id string) bool {
	_, _, err := s.Options(id)
	return err == nil
}

func (s *Store) DeleteSection(string) {}

func (s *Store) GetKeyList(id string) []string {
	_, o, err := s.Options(id)
	if err != nil {
		return nil
	}
	out := []string{"type"}
	for k := range o {
		if k != rootKey {
			out = append(out, k)
		}
	}
	return out
}

func (s *Store) GetValue(id, key string) (string, bool) {
	d, o, err := s.Options(id)
	if err != nil {
		return "", false
	}
	switch key {
	case rootKey:
		return "", false
	case "type":
		return d.Type, true
	case "override.http_proxy":
		p := s.proxy(d, o)
		return p, p != ""
	}
	v, ok := o[key]
	return v, ok
}

func (s *Store) change(id string, edit func(map[string]string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, o, err := s.options(id)
	if err != nil {
		return
	}
	edit(o)
	if _, ok := s.trial[id]; ok {
		s.trial[id] = trial{d, o}
		return
	}
	v, err := s.unlocked()
	if err != nil {
		return
	}
	list := append([]Drive(nil), s.list...)
	for i := range list {
		if list[i].ID == d.ID {
			list[i].Sealed = v.seal(id, o)
		}
	}
	s.write(list)
}

func (s *Store) SetValue(id, key, value string) {
	if old, ok := s.GetValue(id, key); ok && old == value {
		return
	}
	s.change(id, func(o map[string]string) { o[key] = value })
}

func (s *Store) DeleteKey(id, key string) bool {
	_, ok := s.GetValue(id, key)
	if ok {
		s.change(id, func(o map[string]string) { delete(o, key) })
	}
	return ok
}

// Changes are written as they are made.
func (s *Store) Load() error                { return nil }
func (s *Store) Save() error                { return nil }
func (s *Store) Serialize() (string, error) { return "", errors.New("not supported") }
