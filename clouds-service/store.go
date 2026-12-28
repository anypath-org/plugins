package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// stamp orders the versions of an item across computers: the higher
// revision wins, equal ones by the computer that wrote it.
type stamp struct {
	Rev int    `json:"rev"`
	By  string `json:"by"`
}

func (s stamp) after(o stamp) bool { return s.Rev > o.Rev || s.Rev == o.Rev && s.By > o.By }

// Account of a cloud, without its secret.
type Account struct {
	ID       string   `json:"id"`
	Kind     string   `json:"kind"` // aliyun or google
	Name     string   `json:"name"`
	Site     string   `json:"site,omitempty"`     // aliyun: cn or intl
	Key      string   `json:"key"`                // AccessKey ID or the address of the service account
	Projects []string `json:"projects,omitempty"` // google
	Table    string   `json:"table,omitempty"`    // google: the export, when not found by itself
	Low      Money    `json:"low,omitempty"`      // aliyun: tell when the balance is below
	Gone     bool     `json:"gone,omitempty"`     // removed; kept so that no old copy brings it back
	stamp
}

type Note struct {
	Text string `json:"text"`
	stamp
}

type Settings struct {
	Days  int  `json:"days"`  // tell this many days before a server expires; 0 is off
	Spike bool `json:"spike"` // tell of days that cost unusually much
	stamp
}

// config is what computers share when the user turns syncing on.
type config struct {
	Accounts map[string]Account `json:"accounts"`
	Secrets  map[string]string  `json:"secrets"` // sealed when saved, plain within the synced text
	Notes    map[string]Note    `json:"notes"`   // by account/server
	Settings Settings           `json:"settings"`
}

func (c config) clone() config {
	b, _ := json.Marshal(c)
	var n config
	json.Unmarshal(b, &n)
	n.fill()
	return n
}

func (c *config) fill() {
	if c.Accounts == nil {
		c.Accounts = map[string]Account{}
	}
	if c.Secrets == nil {
		c.Secrets = map[string]string{}
	}
	if c.Notes == nil {
		c.Notes = map[string]Note{}
	}
}

// saved is the file: the shared part and what stays on this computer.
type saved struct {
	config
	Device string          `json:"device"`
	Direct map[string]bool `json:"direct,omitempty"` // accounts without the proxy
	Auto   bool            `json:"auto,omitempty"`   // keep the curves of an open server current
	Sync   struct {
		On    bool   `json:"on"`
		Key   string `json:"key,omitempty"` // before 1.7.0, when this program had its own
		Seq   int    `json:"seq"`           // the newest version seen
		Dirty bool   `json:"dirty"`         // changes that were not written yet
	} `json:"sync"`
}

type Store struct {
	data, file string
	mu         sync.Mutex
	vault      *vault
	saved      saved
}

var errNoAccount = errors.New("没有这个账号")

func NewStore(data string) (*Store, error) {
	s := &Store{data: data, file: filepath.Join(data, "clouds.json")}
	s.saved.Settings = Settings{Days: 7, Spike: true}
	b, err := os.ReadFile(s.file)
	if err == nil {
		if json.Unmarshal(b, &s.saved) != nil {
			err = errors.New("云账号列表已损坏：" + s.file)
		}
	} else if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	s.saved.fill()
	if y := &s.saved.Sync; y.Key != "" {
		// What the server holds was sealed with that key; it is written anew.
		y.Key, y.Seq, y.Dirty = "", 0, true
	}
	if s.saved.Device == "" {
		s.saved.Device = newID()
	}
	if s.saved.Direct == nil {
		s.saved.Direct = map[string]bool{}
	}
	return s, err
}

func newID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// writeFile replaces a file as a whole.
func writeFile(file string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", b, 0600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// key opens the vault. The caller holds mu.
func (s *Store) key() (*vault, error) {
	if s.vault != nil {
		return s.vault, nil
	}
	v, err := openVault(s.data, len(s.saved.Secrets) == 0)
	s.vault = v
	return v, err
}

// change applies f to a copy, which is kept only once it is on the disk.
func (s *Store) change(f func(v *saved) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.saved
	next.config = s.saved.config.clone()
	next.Direct = map[string]bool{}
	for k, on := range s.saved.Direct {
		next.Direct[k] = on
	}
	if err := f(&next); err != nil {
		return err
	}
	if err := writeFile(s.file, next); err != nil {
		return errors.New("无法保存设置：" + err.Error())
	}
	s.saved = next
	return nil
}

// edit is a change by the user, to be written to the other computers.
func (s *Store) edit(f func(v *saved) error) error {
	return s.change(func(v *saved) error {
		v.Sync.Dirty = v.Sync.On
		return f(v)
	})
}

func (v *saved) next(old stamp) stamp { return stamp{old.Rev + 1, v.Device} }

func (s *Store) Snapshot() saved {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.saved
	v.config = s.saved.config.clone()
	return v
}

func (s *Store) List() []Account {
	v := s.Snapshot()
	list := []Account{}
	for _, a := range v.Accounts {
		if !a.Gone {
			list = append(list, a)
		}
	}
	slices.SortFunc(list, func(a, b Account) int {
		if c := strings.Compare(a.Name, b.Name); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	return list
}

func (s *Store) Get(id string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.saved.Accounts[id]
	if !ok || a.Gone {
		return a, errNoAccount
	}
	return a, nil
}

func (s *Store) Secret(id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, err := s.key()
	if err != nil {
		return "", err
	}
	return v.open(id, s.saved.Secrets[id])
}

// Put saves an account, with a new secret if it is not empty.
func (s *Store) Put(a Account, secret string, direct bool) error {
	return s.edit(func(v *saved) error {
		if secret != "" {
			k, err := s.key()
			if err != nil {
				return err
			}
			v.Secrets[a.ID] = k.seal(a.ID, secret)
		}
		a.stamp = v.next(v.Accounts[a.ID].stamp)
		v.Accounts[a.ID] = a
		delete(v.Direct, a.ID)
		if direct {
			v.Direct[a.ID] = true
		}
		return nil
	})
}

func (s *Store) Remove(id string) error {
	return s.edit(func(v *saved) error {
		a, ok := v.Accounts[id]
		if !ok || a.Gone {
			return errNoAccount
		}
		v.Accounts[id] = Account{ID: id, Kind: a.Kind, Gone: true, stamp: v.next(a.stamp)}
		v.tidy()
		return nil
	})
}

// tidy drops what belongs to removed accounts.
func (v *saved) tidy() {
	for id, a := range v.Accounts {
		if !a.Gone {
			continue
		}
		delete(v.Secrets, id)
		delete(v.Direct, id)
		for k := range v.Notes {
			if strings.HasPrefix(k, id+"/") {
				delete(v.Notes, k)
			}
		}
	}
}
