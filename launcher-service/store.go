package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

// App is something the user starts through the proxy: an installed
// application, or a terminal that may run a command.
type App struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"` // app, terminal
	// Path is the executable on Windows and the .app bundle on macOS.
	Path string `json:"path,omitempty"`
	// Args are the application's own arguments, as typed on a command line.
	Args string `json:"args,omitempty"`
	// Command runs in a terminal before the shell takes over.
	Command string `json:"command,omitempty"`
	// Flag adds --proxy-server, which Chromium and Electron need.
	Flag bool `json:"flag"`
	// Env sets HTTP_PROXY and its relatives.
	Env bool `json:"env"`
	// Shortcut is the desktop shortcut made for this app, if any.
	Shortcut string `json:"shortcut,omitempty"`
}

type config struct {
	// Proxy is the address the user chose here; empty follows the host.
	Proxy string `json:"proxy,omitempty"`
	// Seen is the last address the host handed over. Shortcuts run without
	// the host and still need it.
	Seen string `json:"seen,omitempty"`
	Apps []App  `json:"apps"`
	// Language is the interface's, for shortcuts and their dialogs.
	Language string `json:"language,omitempty"`
}

// Store keeps the apps and the proxy address in the plugin's data directory.
type Store struct {
	mu   sync.Mutex
	file string
	c    config
}

func OpenStore(data string) (*Store, error) {
	s := &Store{file: filepath.Join(data, "launcher.json")}
	b, err := os.ReadFile(s.file)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &s.c); err != nil {
		return nil, errors.New("设置文件已损坏：" + s.file)
	}
	speaksEnglish.Store(s.c.Language == "en")
	return s, nil
}

func (s *Store) save() error {
	b, err := json.MarshalIndent(s.c, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, s.file)
}

// Hear keeps the language of the interface once it changes.
func (s *Store) Hear(r *http.Request) error {
	hear(r)
	s.mu.Lock()
	defer s.mu.Unlock()
	language := ""
	if speaksEnglish.Load() {
		language = "en"
	}
	if language == s.c.Language {
		return nil
	}
	s.c.Language = language
	return s.save()
}

var proxyHost = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$`)

// ParseProxy checks an HTTP proxy address, host:port with or without
// http://, and returns it as http://host:port. Same rule as the host.
func ParseProxy(address string) (string, error) {
	bad := errors.New("代理地址无效，请填写 HTTP 代理主机和端口，例如 127.0.0.1:7890")
	rest := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(address), "http://"), "/")
	host, port, err := net.SplitHostPort(rest)
	if err != nil {
		return "", bad
	}
	if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
		return "", bad
	}
	if ip := net.ParseIP(host); ip == nil && !proxyHost.MatchString(host) {
		return "", bad
	}
	return "http://" + net.JoinHostPort(host, port), nil
}

// Proxy is the address apps start with: the user's, else the host's.
// own tells which.
func (s *Store) Proxy() (address string, own bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.c.Proxy != "" {
		return s.c.Proxy, true
	}
	return s.c.Seen, false
}

// SetProxy saves the user's address; empty follows the host again.
func (s *Store) SetProxy(address string) error {
	if strings.TrimSpace(address) != "" {
		var err error
		if address, err = ParseProxy(address); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.c.Proxy = strings.TrimSpace(address)
	return s.save()
}

// See records the address of the host, or that it has none.
func (s *Store) See(address string) error {
	if address != "" {
		var err error
		if address, err = ParseProxy(address); err != nil {
			address = ""
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.c.Seen == address {
		return nil
	}
	s.c.Seen = address
	return s.save()
}

func (s *Store) Apps() []App {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]App{}, s.c.Apps...)
}

func (s *Store) App(id string) (App, bool) {
	for _, a := range s.Apps() {
		if a.ID == id {
			return a, true
		}
	}
	return App{}, false
}

var unsafeText = regexp.MustCompile("[\x00-\x1f‪-‮⁦-⁩]")

func check(a *App) error {
	a.Name, a.Path, a.Args, a.Command = strings.TrimSpace(a.Name), strings.TrimSpace(a.Path), strings.TrimSpace(a.Args), strings.TrimSpace(a.Command)
	for _, v := range []string{a.Name, a.Path, a.Args, a.Command} {
		if unsafeText.MatchString(v) || len(v) > 2048 {
			return errors.New("内容含有不允许的字符或过长")
		}
	}
	if a.Name == "" || utf8.RuneCountInString(a.Name) > 60 {
		return errors.New("请填写名称（不超过 60 个字）")
	}
	switch a.Kind {
	case "terminal":
		a.Path, a.Args, a.Flag, a.Env = "", "", false, true
	case "app":
		a.Command = ""
		if a.Path == "" {
			return errors.New("请填写应用路径")
		}
		if !filepath.IsAbs(a.Path) {
			return errors.New("应用路径要写完整路径")
		}
		if _, err := os.Stat(a.Path); err != nil {
			return errors.New("找不到这个应用：" + a.Path)
		}
		if !a.Flag && !a.Env {
			return errors.New("「启动参数」和「环境变量」至少选一种")
		}
	default:
		return errors.New("类型无效")
	}
	return nil
}

// Put adds an app (empty ID) or replaces one, keeping its shortcut.
func (s *Store) Put(a App) (App, error) {
	if err := check(&a); err != nil {
		return a, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	at := -1
	for i, b := range s.c.Apps {
		if b.ID == a.ID && a.ID != "" {
			at = i
		} else if b.Name == a.Name {
			return a, errors.New("已有同名的应用")
		}
	}
	switch {
	case at >= 0:
		a.Shortcut = s.c.Apps[at].Shortcut
		s.c.Apps[at] = a
	case a.ID != "":
		return a, errors.New("没有这个应用")
	default:
		b := make([]byte, 6)
		rand.Read(b)
		a.ID, a.Shortcut = hex.EncodeToString(b), ""
		s.c.Apps = append(s.c.Apps, a)
	}
	return a, s.save()
}

// SetShortcut records where an app's desktop shortcut is.
func (s *Store) SetShortcut(id, path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.c.Apps {
		if s.c.Apps[i].ID == id {
			s.c.Apps[i].Shortcut = path
			return s.save()
		}
	}
	return errors.New("没有这个应用")
}

func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, a := range s.c.Apps {
		if a.ID == id {
			s.c.Apps = append(s.c.Apps[:i], s.c.Apps[i+1:]...)
			return s.save()
		}
	}
	return errors.New("没有这个应用")
}
