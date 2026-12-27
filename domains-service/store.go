package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

type Favorite struct {
	Name
	Result Result `json:"result"` // the last that was not unknown
}

type saved struct {
	Suffixes  []string   `json:"suffixes"`
	Favorites []Favorite `json:"favorites"`
}

type Store struct {
	file  string
	mu    sync.Mutex
	saved saved
}

func NewStore(data string) (*Store, error) {
	s := &Store{file: filepath.Join(data, "domains.json")}
	b, err := os.ReadFile(s.file)
	if err == nil {
		if json.Unmarshal(b, &s.saved) != nil {
			err = errors.New("保存的收藏已损坏：" + s.file)
		}
	} else if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if s.saved.Suffixes == nil {
		s.saved.Suffixes = []string{"com", "cn", "com.cn", "net", "ai", "io", "dev", "app", "co", "me", "xyz", "top"}
	}
	if s.saved.Favorites == nil {
		s.saved.Favorites = []Favorite{}
	}
	return s, err
}

func (s *Store) Get() saved {
	s.mu.Lock()
	defer s.mu.Unlock()
	return saved{slices.Clone(s.saved.Suffixes), slices.Clone(s.saved.Favorites)}
}

// change applies f to a copy, which is kept only once it is on the disk.
func (s *Store) change(f func(v *saved) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := saved{slices.Clone(s.saved.Suffixes), slices.Clone(s.saved.Favorites)}
	if err := f(&next); err != nil {
		return err
	}
	b, err := json.Marshal(next)
	if err == nil {
		err = os.MkdirAll(filepath.Dir(s.file), 0700)
	}
	if err == nil {
		err = os.WriteFile(s.file+".tmp", b, 0600)
	}
	if err == nil {
		err = os.Rename(s.file+".tmp", s.file)
	}
	if err != nil {
		return errors.New("无法保存：" + err.Error())
	}
	s.saved = next
	return nil
}

func (v *saved) find(ascii string) int {
	return slices.IndexFunc(v.Favorites, func(f Favorite) bool { return f.ASCII == ascii })
}

func (s *Store) Favorite(n Name, r Result, on bool) error {
	return s.change(func(v *saved) error {
		i := v.find(n.ASCII)
		switch {
		case !on && i >= 0:
			v.Favorites = slices.Delete(v.Favorites, i, i+1)
		case on && i < 0:
			if len(v.Favorites) >= maxNames {
				return errors.New("最多收藏 200 个域名")
			}
			v.Favorites = append(v.Favorites, Favorite{n, r})
		}
		return nil
	})
}

// Keep saves a new result of a favorite.
func (s *Store) Keep(n Name, r Result) {
	if r.Status == Unknown {
		return
	}
	s.mu.Lock()
	known := s.saved.find(n.ASCII) >= 0
	s.mu.Unlock()
	if known {
		s.change(func(v *saved) error {
			if i := v.find(n.ASCII); i >= 0 {
				v.Favorites[i].Result = r
			}
			return nil
		})
	}
}

func (s *Store) SetSuffixes(list []string) error {
	out := []string{}
	for _, t := range list {
		x, err := parseSuffix(t)
		if err != nil {
			return err
		}
		if !slices.Contains(out, x) {
			out = append(out, x)
		}
	}
	if len(out) == 0 {
		return errors.New("至少保留一个后缀")
	}
	if len(out) > 40 {
		return errors.New("最多选 40 个后缀")
	}
	return s.change(func(v *saved) error { v.Suffixes = out; return nil })
}
