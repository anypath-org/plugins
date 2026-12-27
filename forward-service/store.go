package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// Offer is a port this computer opened to the account's other devices.
type Offer struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`   // http, https or tcp
	Target string `json:"target"` // host:port as seen from this computer
}

// Use is a port of another device used on this computer.
type Use struct {
	Device     string `json:"device"`
	DeviceName string `json:"deviceName"`
	Offer      string `json:"offer"`
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Port       int    `json:"port"` // on 127.0.0.1
}

// Store keeps offers and uses in two files. The command line changes
// offers.json while the program runs, so it is read every time.
type Store struct {
	dir string
	mu  sync.Mutex
}

func NewStore(data string) *Store { return &Store{dir: data} }

func readList[T any](file string) ([]T, error) {
	b, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return []T{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := []T{}
	if json.Unmarshal(b, &out) != nil {
		return nil, errors.New("保存的设置已损坏：" + file)
	}
	return out, nil
}

func writeList[T any](file string, list []T) error {
	b, err := json.MarshalIndent(list, "", "  ")
	if err == nil {
		err = os.MkdirAll(filepath.Dir(file), 0700)
	}
	if err == nil {
		err = os.WriteFile(file+".tmp", b, 0600)
	}
	if err == nil {
		err = os.Rename(file+".tmp", file)
	}
	if err != nil {
		return errors.New("无法保存：" + err.Error())
	}
	return nil
}

func (s *Store) offers() string { return filepath.Join(s.dir, "offers.json") }
func (s *Store) uses() string   { return filepath.Join(s.dir, "uses.json") }

func (s *Store) Offers() ([]Offer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return readList[Offer](s.offers())
}

func (s *Store) Offer(id string) (Offer, bool) {
	list, _ := s.Offers()
	for _, o := range list {
		if o.ID == id && id != "" {
			return o, true
		}
	}
	return Offer{}, false
}

var hostName = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$`)

// target completes "8080" to "127.0.0.1:8080".
func target(text string) (string, error) {
	text = strings.TrimSpace(text)
	if _, err := strconv.Atoi(text); err == nil {
		text = "127.0.0.1:" + text
	}
	host, port, err := net.SplitHostPort(text)
	if err != nil {
		return "", errors.New("请写端口，如 8080，或 主机:端口，如 192.168.1.1:80")
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return "", errors.New("端口要在 1 到 65535 之间")
	}
	if host == "" {
		host = "127.0.0.1"
	}
	if net.ParseIP(host) == nil && (!hostName.MatchString(host) || len(host) > 253) {
		return "", errors.New("主机无效")
	}
	return net.JoinHostPort(host, strconv.Itoa(n)), nil
}

func (s *Store) AddOffer(o Offer) (Offer, error) {
	at, err := target(o.Target)
	if err != nil {
		return o, err
	}
	o.Target = at
	if o.Kind != "http" && o.Kind != "https" && o.Kind != "tcp" {
		return o, errors.New("类型只能是 http、https 或 tcp")
	}
	if o.Name = strings.Join(strings.Fields(o.Name), " "); o.Name == "" {
		o.Name = strings.TrimPrefix(at, "127.0.0.1:")
	}
	if len([]rune(o.Name)) > 40 {
		return o, errors.New("名称最多 40 个字")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := readList[Offer](s.offers())
	if err != nil {
		return o, err
	}
	for _, x := range list {
		if x.Target == o.Target {
			return o, errors.New("已经开放了 " + o.Target)
		}
	}
	if len(list) >= 50 {
		return o, errors.New("最多开放 50 个端口")
	}
	b := make([]byte, 6)
	rand.Read(b)
	o.ID = hex.EncodeToString(b)
	return o, writeList(s.offers(), append(list, o))
}

func (s *Store) RemoveOffer(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := readList[Offer](s.offers())
	if err != nil {
		return err
	}
	next := slices.DeleteFunc(slices.Clone(list), func(o Offer) bool { return o.ID == id })
	if len(next) == len(list) {
		return errors.New("没有这个编号")
	}
	return writeList(s.offers(), next)
}

func (s *Store) Uses() ([]Use, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return readList[Use](s.uses())
}
func (s *Store) SaveUses(list []Use) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return writeList(s.uses(), list)
}
