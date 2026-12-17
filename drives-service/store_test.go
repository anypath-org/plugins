package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zalando/go-keyring"
)

func add(t *testing.T, s *Store, name string, o map[string]string) Drive {
	t.Helper()
	d := s.Try(Drive{Name: name, Type: "webdav", Mode: "ro"}, o)
	if err := s.Keep(d.ID, ""); err != nil {
		t.Fatal(err)
	}
	return d
}

func withKeyring(t *testing.T, on bool) {
	old := useKeyring
	useKeyring = on
	t.Cleanup(func() { useKeyring = old; keyring.MockInit() })
}

func TestSealedOnDisk(t *testing.T) {
	for _, ring := range []bool{true, false} {
		withKeyring(t, ring)
		data := t.TempDir()
		s := NewStore(data)
		d := add(t, s, "网盘", map[string]string{"url": "https://nas.example/", "user": "somebody", "pass": "s3cret", rootKey: "私人"})
		s.SetValue(d.ID, "token", "t0ken-value")
		for _, f := range []string{"drives.json", "key"} {
			b, err := os.ReadFile(filepath.Join(data, f))
			if f == "key" {
				if ring != errors.Is(err, os.ErrNotExist) {
					t.Fatal("key file", ring, err)
				}
				continue
			}
			for _, secret := range []string{"nas.example", "somebody", "s3cret", "t0ken", "私人"} {
				if strings.Contains(string(b), secret) {
					t.Fatal("in the clear:", secret)
				}
			}
			if fi, _ := os.Stat(filepath.Join(data, f)); fi.Mode().Perm() != 0600 {
				t.Fatal(fi.Mode())
			}
		}
		// Another process reads it, including the token written back.
		again := NewStore(data)
		if v, _ := again.GetValue(d.ID, "token"); v != "t0ken-value" {
			t.Fatal(v)
		}
		if _, ok := again.GetValue(d.ID, rootKey); ok {
			t.Fatal("our option is visible to rclone")
		}
	}
}

func TestKeyringUnavailable(t *testing.T) {
	withKeyring(t, true)
	data := t.TempDir()
	d := add(t, NewStore(data), "网盘", map[string]string{"url": "x"})
	before, _ := os.ReadFile(filepath.Join(data, "drives.json"))
	keyring.MockInitWithError(errors.New("locked"))
	s := NewStore(data)
	if _, _, err := s.Options(d.ID); err == nil || !strings.Contains(err.Error(), "钥匙串") {
		t.Fatal(err)
	}
	s.SetValue(d.ID, "token", "x")
	n := s.Try(Drive{Name: "乙", Type: "webdav", Mode: "ro"}, map[string]string{})
	if err := s.Keep(n.ID, ""); err == nil {
		t.Fatal("saved with another key")
	}
	if after, _ := os.ReadFile(filepath.Join(data, "drives.json")); string(after) != string(before) {
		t.Fatal("overwritten")
	}
	if _, err := os.Stat(filepath.Join(data, "key")); err == nil {
		t.Fatal("made a new key")
	}
	if err := s.Remove(d.ID); err != nil {
		t.Fatal("cannot remove", err)
	}
}

func TestReplacedAccount(t *testing.T) {
	s := NewStore(t.TempDir())
	d := add(t, s, "网盘", map[string]string{"user": "a"})
	n := s.Try(Drive{Name: "网盘", Type: "webdav", Mode: "ro"}, map[string]string{"user": "b"})
	s.SetValue(n.ID, "token", "new") // during verification
	if err := s.Keep(n.ID, d.ID); err != nil {
		t.Fatal(err)
	}
	// A connection of the old account refreshes its token late.
	s.SetValue(d.ID, "token", "old")
	if v, _ := s.GetValue(n.ID, "token"); v != "new" {
		t.Fatal(v)
	}
	if l, _ := s.List(); len(l) != 1 || l[0].ID != n.ID {
		t.Fatal(l)
	}
}
