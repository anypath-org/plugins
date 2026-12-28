package main

import (
	"bytes"
	"encoding/json"
	"errors"
)

// Merges the shared part with what other computers wrote. The page reads and
// writes the space server and has AnyPath seal the text with the account's
// sync key (openspec/changes/sync-key), which this program never sees.

// document is the synced text. Seq rises with every write.
type document struct {
	Seq int `json:"seq"`
	config
}

func formatDocument(d document) (string, error) {
	plain, _ := json.Marshal(d)
	// Sealing adds 60 bytes and a third; the server takes 65536 characters.
	if (len(plain)+60)*4/3+8 > 65536 {
		return "", errors.New("云账号和备注太多，超过了同步的上限")
	}
	return string(plain), nil
}

func parseDocument(text string) (d document, err error) {
	newer := errors.New("同步数据来自更新的版本，请先更新插件")
	if json.Unmarshal([]byte(text), &d) != nil {
		return d, newer
	}
	d.fill()
	for id, a := range d.Accounts {
		// Unknown to this version, or a secret is missing.
		if a.ID != id || !a.Gone && (d.Secrets[id] == "" || a.Kind != "aliyun" && a.Kind != "google") {
			return d, newer
		}
	}
	return d, nil
}

// merge takes the newer version of every item. Secrets are plain in both.
func merge(a, b config) config {
	out := a.clone()
	for id, x := range b.Accounts {
		if old, ok := out.Accounts[id]; !ok || x.after(old.stamp) {
			out.Accounts[id] = x
			if s := b.Secrets[id]; s != "" {
				out.Secrets[id] = s
			}
		}
	}
	for k, x := range b.Notes {
		if old, ok := out.Notes[k]; !ok || x.after(old.stamp) {
			out.Notes[k] = x
		}
	}
	if b.Settings.after(out.Settings.stamp) {
		out.Settings = b.Settings
	}
	v := saved{config: out}
	v.tidy()
	return v.config
}

func same(a, b config) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}

// SyncReply tells the page what to do with the space server.
type SyncReply struct {
	State    string `json:"state"` // ok, empty or old
	Write    string `json:"write,omitempty"`
	Revision int    `json:"revision"`
	Seq      int    `json:"seq,omitempty"`
	Changed  bool   `json:"changed,omitempty"` // of this computer's accounts
}

// plain is the shared part with secrets opened. The caller holds mu.
func (s *Store) plain() (config, *vault, error) {
	k, err := s.key()
	if err != nil {
		return config{}, nil, err
	}
	c := s.saved.config.clone()
	for id, sealed := range c.Secrets {
		if c.Secrets[id], err = k.open(id, sealed); err != nil {
			return c, nil, err
		}
	}
	return c, k, nil
}

// SyncStart turns syncing on.
func (s *Store) SyncStart() error {
	return s.change(func(v *saved) error {
		v.Sync.On, v.Sync.Seq, v.Sync.Dirty = true, 0, true
		return nil
	})
}

func (s *Store) SyncStop() error {
	return s.change(func(v *saved) error {
		v.Sync.On, v.Sync.Seq, v.Sync.Dirty = false, 0, false
		return nil
	})
}

// SyncPull merges what the server holds and returns what to write to it, if
// anything. With force, this computer's settings replace the server's; again
// asks to write even what is unchanged, because the key was changed.
func (s *Store) SyncPull(value string, revision int, force, again bool) (SyncReply, error) {
	r := SyncReply{State: "ok", Revision: revision}
	err := s.change(func(v *saved) error {
		if !v.Sync.On {
			return errors.New("没有开启同步")
		}
		mine, k, err := s.plain()
		if err != nil {
			return err
		}
		all, seq, write := mine, v.Sync.Seq, true
		if value == "" {
			// Cleared by the user, by another computer, or by the server.
			if seq > 0 && !force {
				r.State = "empty"
				return nil
			}
		} else if !force {
			d, err := parseDocument(value)
			if err != nil {
				return err
			}
			if d.Seq < seq {
				r.State = "old"
				return nil
			}
			seq = d.Seq
			all = merge(mine, d.config)
			write = again || !same(all, d.config)
		}
		if write {
			r.Seq = seq + 1
			if r.Write, err = formatDocument(document{r.Seq, all}); err != nil {
				return err
			}
		}
		r.Changed = !same(all, mine)
		v.config = all.clone()
		for id, text := range v.Secrets {
			if text == mine.Secrets[id] {
				v.Secrets[id] = s.saved.Secrets[id]
			} else {
				v.Secrets[id] = k.seal(id, text)
			}
		}
		v.tidy()
		v.Sync.Seq, v.Sync.Dirty = seq, write
		return nil
	})
	return r, err
}

// SyncWritten: the server took version seq.
func (s *Store) SyncWritten(seq int) error {
	return s.change(func(v *saved) error {
		if v.Sync.On && seq == v.Sync.Seq+1 {
			v.Sync.Seq, v.Sync.Dirty = seq, false
		}
		return nil
	})
}
