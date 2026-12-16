package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// parts remembers unfinished uploads so stale ones can be removed without
// walking every share.
type parts struct {
	file string
	mu   sync.Mutex
}

type partKey struct {
	Share string `json:"share"`
	Path  string `json:"path"` // the part file inside the share
	Seen  int64  `json:"seen"`
}

func (p *parts) load() []partKey {
	var list []partKey
	if b, err := os.ReadFile(p.file); err == nil {
		json.Unmarshal(b, &list)
	}
	return list
}

func (p *parts) store(list []partKey) {
	b, _ := json.Marshal(list)
	os.MkdirAll(filepath.Dir(p.file), 0700)
	tmp := p.file + ".tmp"
	if os.WriteFile(tmp, b, 0600) == nil {
		os.Rename(tmp, p.file)
	}
}

func (p *parts) touch(share, rel string, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	list := p.load()
	for i := range list {
		if list[i].Share == share && list[i].Path == rel {
			list[i].Seen = now.UnixMilli()
			p.store(list)
			return
		}
	}
	p.store(append(list, partKey{share, rel, now.UnixMilli()}))
}

func (p *parts) done(share, rel string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	list := p.load()
	out := list[:0]
	for _, k := range list {
		if k.Share != share || k.Path != rel {
			out = append(out, k)
		}
	}
	p.store(out)
}

func (p *parts) clean(s *Service, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	list := p.load()
	out := list[:0]
	for _, k := range list {
		if now.Sub(time.UnixMilli(k.Seen)) <= partKeep {
			out = append(out, k)
			continue
		}
		if sh, ok := s.store.Find(k.Share); ok {
			if root, err := os.OpenRoot(sh.Path); err == nil {
				root.Remove(k.Path)
				root.Close()
			}
		}
	}
	p.store(out)
}
