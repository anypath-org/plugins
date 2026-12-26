package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
)

// The synced text is sealed here and only carried by the page. The space
// server sees its length and when it changed, nothing else.
//
//	"1." base64( salt[32] nonce[12] AES-256-GCM(document) )
//
// Every write takes a new salt, and so a new key derived from the user's.

const (
	syncFormat = "1."
	syncAbout  = "anypath clouds sync v1"
	syncUnits  = 65536 // of the space server
)

// alphabet of Crockford's base 32: no I, L, O and U.
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// A sync key is 128 random bits and 12 bits that catch typing errors,
// written as 28 characters.
func check(key []byte) int64 {
	s := sha256.Sum256(append([]byte("anypath clouds key"), key...))
	return int64(s[0])<<4 | int64(s[1])>>4
}

func formatKey(key []byte) string {
	n := new(big.Int).SetBytes(key)
	n.Lsh(n, 12).Or(n, big.NewInt(check(key)))
	out := make([]byte, 28)
	for i := 27; i >= 0; i-- {
		out[i] = alphabet[new(big.Int).And(n, big.NewInt(31)).Int64()]
		n.Rsh(n, 5)
	}
	groups := []string{}
	for i := 0; i < 28; i += 4 {
		groups = append(groups, string(out[i:i+4]))
	}
	return strings.Join(groups, "-")
}

func parseKey(s string) ([]byte, error) {
	s = strings.NewReplacer("-", "", " ", "", "\n", "", "\t", "", "O", "0", "I", "1", "L", "1").Replace(strings.ToUpper(s))
	if len(s) != 28 {
		return nil, errors.New("同步密钥应为 28 个字母和数字")
	}
	n := new(big.Int)
	for _, c := range s {
		i := strings.IndexRune(alphabet, c)
		if i < 0 {
			return nil, errors.New("同步密钥里有不会出现的字符，请检查")
		}
		n.Lsh(n, 5).Or(n, big.NewInt(int64(i)))
	}
	sum := new(big.Int).And(n, big.NewInt(4095)).Int64()
	key := n.Rsh(n, 12).FillBytes(make([]byte, 16))
	if check(key) != sum {
		return nil, errors.New("同步密钥有错字，请检查")
	}
	return key, nil
}

func syncCipher(key, salt []byte) cipher.AEAD {
	k, err := hkdf.Key(sha256.New, key, salt, syncAbout, 32)
	if err != nil {
		panic(err)
	}
	b, _ := aes.NewCipher(k)
	a, _ := cipher.NewGCM(b)
	return a
}

// document is the synced text. Seq rises with every write.
type document struct {
	Seq int `json:"seq"`
	config
}

func sealDocument(key []byte, d document) (string, error) {
	plain, _ := json.Marshal(d)
	head := make([]byte, 32+12)
	rand.Read(head)
	a := syncCipher(key, head[:32])
	text := syncFormat + base64.StdEncoding.EncodeToString(a.Seal(head, head[32:], plain, []byte(syncFormat)))
	if len(text) > syncUnits {
		return "", errors.New("云账号和备注太多，超过了同步的上限")
	}
	return text, nil
}

var errWrongKey = errors.New("这不是这份同步数据的密钥，或者数据已损坏")

func openDocument(key []byte, text string) (d document, err error) {
	body, ok := strings.CutPrefix(text, syncFormat)
	if !ok {
		return d, errors.New("同步数据来自更新的版本，请先更新插件")
	}
	b, err := base64.StdEncoding.DecodeString(body)
	if err != nil || len(b) < 44 {
		return d, errWrongKey
	}
	plain, err := syncCipher(key, b[:32]).Open(nil, b[32:44], b[44:], []byte(syncFormat))
	if err != nil {
		return d, errWrongKey
	}
	if json.Unmarshal(plain, &d) != nil {
		return d, errWrongKey
	}
	d.fill()
	for id, a := range d.Accounts {
		// Unknown to this version, or a secret is missing.
		if a.ID != id || !a.Gone && (d.Secrets[id] == "" || a.Kind != "aliyun" && a.Kind != "google") {
			return d, errors.New("同步数据来自更新的版本，请先更新插件")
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
	State    string `json:"state"` // ok, empty, old or locked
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

func (s *Store) syncKey() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.saved.Sync.On {
		return nil, errors.New("没有开启同步")
	}
	k, err := s.key()
	if err != nil {
		return nil, err
	}
	text, err := k.open("sync", s.saved.Sync.Key)
	if err != nil {
		return nil, err
	}
	return parseKey(text)
}

// SyncStart turns syncing on with a new key.
func (s *Store) SyncStart() (string, error) {
	key := make([]byte, 16)
	rand.Read(key)
	return formatKey(key), s.setKey(key)
}

func (s *Store) setKey(key []byte) error {
	return s.change(func(v *saved) error {
		k, err := s.key()
		if err != nil {
			return err
		}
		v.Sync.On, v.Sync.Seq, v.Sync.Dirty, v.Sync.Key = true, 0, true, k.seal("sync", formatKey(key))
		return nil
	})
}

// SyncJoin turns syncing on with the key of another computer, which must
// open what the server holds.
func (s *Store) SyncJoin(text, value string) error {
	key, err := parseKey(text)
	if err != nil {
		return err
	}
	if value == "" {
		return errors.New("空间服务器上没有同步数据，请先在另一台电脑上开启同步")
	}
	if _, err := openDocument(key, value); err != nil {
		return err
	}
	return s.setKey(key)
}

func (s *Store) SyncStop() error {
	return s.change(func(v *saved) error {
		v.Sync.On, v.Sync.Seq, v.Sync.Dirty, v.Sync.Key = false, 0, false, ""
		return nil
	})
}

// SyncPull merges what the server holds and returns what to write to it, if
// anything. With force, this computer's settings replace the server's.
func (s *Store) SyncPull(value string, revision int, force bool) (SyncReply, error) {
	r := SyncReply{State: "ok", Revision: revision}
	key, err := s.syncKey()
	if err != nil {
		return r, err
	}
	err = s.change(func(v *saved) error {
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
			d, err := openDocument(key, value)
			if errors.Is(err, errWrongKey) {
				r.State = "locked"
				return nil
			}
			if err != nil {
				return err
			}
			if d.Seq < seq {
				r.State = "old"
				return nil
			}
			seq = d.Seq
			all = merge(mine, d.config)
			write = !same(all, d.config)
		}
		if write {
			r.Seq = seq + 1
			if r.Write, err = sealDocument(key, document{r.Seq, all}); err != nil {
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
