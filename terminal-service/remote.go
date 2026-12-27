package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// Host is a server the user connects to.
type Host struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Address string `json:"address"` // user@host, or a name in the ssh configuration
	Port    int    `json:"port,omitempty"`
	Key     string `json:"key,omitempty"` // file
	Keep    bool   `json:"keep,omitempty"`
}

const (
	hostPrefix  = "host:" // of the shell ID of a saved server
	knownPrefix = "ssh:"  // and of one in the ssh configuration
	// What ssh ends with when it could not connect or lost the connection.
	disconnected = 255
)

func (h Host) label() string {
	if h.Name != "" {
		return h.Name
	}
	return h.Address
}

// plainAddress: nothing ssh, or a shell on the way to it, takes for more
// than a name.
func plainAddress(s string) bool {
	return s != "" && len(s) <= 255 && s[0] != '-' && !strings.HasSuffix(s, "@") && !strings.Contains(s, "@-") &&
		!strings.ContainsFunc(s, func(r rune) bool {
			return unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune("'\"`$;&|<>(){}*?!#", r)
		})
}

func (h *Host) check() error {
	h.Name, h.Address, h.Key = strings.TrimSpace(h.Name), strings.TrimSpace(h.Address), strings.TrimSpace(h.Key)
	// host:22; more colons are an IPv6 address.
	if a, p, ok := strings.Cut(h.Address, ":"); ok && !strings.Contains(p, ":") {
		if n, err := strconv.Atoi(p); err == nil {
			h.Address, h.Port = a, n
		}
	}
	if !plainAddress(h.Address) {
		return errors.New("服务器地址无效，例如 root@192.168.1.10")
	}
	if h.Port < 0 || h.Port > 65535 {
		return errors.New("端口应在 1 到 65535 之间")
	}
	if len([]rune(h.Name)) > 64 {
		return errors.New("名称最多 64 个字符")
	}
	if len(h.Key) > 1000 || strings.ContainsFunc(h.Key, unicode.IsControl) {
		return errors.New("密钥文件无效")
	}
	if h.ID == "" {
		h.ID = newID()
	}
	return nil
}

// keepName is the tmux session of the n-th terminal on a server.
func keepName(slot int) string {
	if slot < 2 {
		return "main"
	}
	return fmt.Sprintf("main-%d", slot)
}

// testOptions come first in tests.
var testOptions []string

// options say how to reach the server.
func (h Host) options() []string {
	// Notices within a minute that the connection is gone.
	args := append(slices.Clone(testOptions), "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3")
	if h.Port != 0 {
		args = append(args, "-p", strconv.Itoa(h.Port))
	}
	if h.Key != "" {
		args = append(args, "-i", h.Key)
	}
	return args
}

// arguments for ssh. Its own questions (is this the right server, the
// password) are asked in the terminal.
func (h Host) arguments(slot int) []string {
	args := append([]string{"-t"}, append(h.options(), "--", h.Address)...)
	if h.Keep {
		// Without double quotes, which Windows would need escaped; sh, as the
		// account may have any shell. -u: the locale may not say UTF-8.
		args = append(args, "exec sh -c 'command -v tmux >/dev/null 2>&1 && exec tmux -u new-session -A -s "+keepName(slot)+
			"; echo "+say("服务器上没有 tmux，无法保持会话，断线后任务会中断。")+"; exec ${SHELL:-sh} -l'")
	}
	return args
}

func (h Host) shell(slot int) (shell, error) {
	path, args, err := sshCommand(h.arguments(slot))
	return shell{ID: h.ID, Name: h.label(), path: path, args: args, host: &h, slot: slot}, err
}

// server finds what a shell ID of a server stands for.
func (s *Service) server(id string) (*Host, error) {
	// Also an address just typed, with or without a port.
	if name, ok := strings.CutPrefix(id, knownPrefix); ok {
		h := Host{Address: name}
		if err := h.check(); err != nil {
			return nil, err
		}
		h.ID = id
		return &h, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, h := range s.settings.Hosts {
		if hostPrefix+h.ID == id {
			h.ID = id
			return &h, nil
		}
	}
	return nil, errors.New("找不到这台服务器，可能已被删除")
}

// slot is the first not taken by another terminal on the server, also by
// one that waits to be connected again.
func (s *Service) slot(id string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 1
	for slices.ContainsFunc(s.sessions, func(x *session) bool { return x.shell.ID == id && x.shell.slot == n }) {
		n++
	}
	return n
}

// knownHosts lists the names in the user's ssh configuration.
func knownHosts() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return []string{}
	}
	return readHosts(filepath.Join(home, ".ssh"), "config")
}

func readHosts(dir, name string) []string {
	out, files := []string{}, 0
	var read func(file string, depth int)
	read = func(file string, depth int) {
		fi, err := os.Stat(file)
		if files++; err != nil || !fi.Mode().IsRegular() || fi.Size() > 1<<20 || depth > 8 || files > 100 {
			return
		}
		b, _ := os.ReadFile(file)
		for _, l := range strings.Split(string(b), "\n") {
			key, values := configLine(l)
			switch key {
			case "host":
				for _, v := range values {
					if plainAddress(v) && !slices.Contains(out, v) && len(out) < 200 {
						out = append(out, v)
					}
				}
			case "include":
				for _, v := range values {
					if rest, ok := strings.CutPrefix(v, "~/"); ok {
						v = filepath.Join(filepath.Dir(dir), rest)
					} else if !filepath.IsAbs(v) {
						v = filepath.Join(dir, v)
					}
					list, _ := filepath.Glob(v)
					for _, f := range list {
						read(f, depth+1)
					}
				}
			}
		}
	}
	read(filepath.Join(dir, name), 0)
	return out
}

// configLine splits `Key value "other value"` or `Key=value`.
func configLine(l string) (string, []string) {
	l = strings.TrimSpace(strings.TrimPrefix(l, "\ufeff"))
	i := strings.IndexFunc(l, func(r rune) bool { return unicode.IsSpace(r) || r == '=' })
	if i < 0 || l[0] == '#' {
		return "", nil
	}
	key := strings.ToLower(l[:i])
	l = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(l[i:]), "="))
	var out []string
	for l != "" && l[0] != '#' {
		var v string
		if l[0] == '"' {
			v, l, _ = strings.Cut(l[1:], `"`)
		} else if n := strings.IndexFunc(l, unicode.IsSpace); n >= 0 {
			v, l = l[:n], l[n:]
		} else {
			v, l = l, ""
		}
		out, l = append(out, v), strings.TrimSpace(l)
	}
	return key, out
}

// keyList is what a folder holds to log in with.
type keyList struct {
	Dir   string   `json:"dir"`
	Keys  []string `json:"keys"`  // names of private keys ssh can use
	Putty []string `json:"putty"` // and of those only PuTTY can
}

// findKeys looks into a folder, ~/.ssh for "". Only names leave here.
func findKeys(dir string) (keyList, error) {
	usual := dir == ""
	if usual {
		home, err := os.UserHomeDir()
		if err != nil {
			return keyList{}, err
		}
		dir = filepath.Join(home, ".ssh")
	}
	l := keyList{Dir: dir, Keys: []string{}, Putty: []string{}}
	if !filepath.IsAbs(dir) {
		return l, errors.New("目录无效")
	}
	list, err := os.ReadDir(dir)
	if err != nil && !usual {
		return l, errors.New("无法读取这个文件夹")
	}
	for _, e := range list {
		// Stat: a key may be a link. Never open what is no plain file.
		file := filepath.Join(dir, e.Name())
		if fi, err := os.Stat(file); err != nil || !fi.Mode().IsRegular() || fi.Size() > 64<<10 || len(l.Keys)+len(l.Putty) >= 200 {
			continue
		}
		switch start := firstBytes(file); {
		case bytes.HasPrefix(start, []byte("PuTTY-User-Key-File-")):
			l.Putty = append(l.Putty, e.Name())
		case bytes.HasPrefix(start, []byte("-----BEGIN ")) && bytes.Contains(start, []byte("PRIVATE KEY-----")):
			l.Keys = append(l.Keys, e.Name())
		}
	}
	return l, nil
}

func firstBytes(file string) []byte {
	f, err := os.Open(file)
	if err != nil {
		return nil
	}
	defer f.Close()
	b := make([]byte, 64)
	n, _ := io.ReadFull(f, b)
	return b[:n]
}
