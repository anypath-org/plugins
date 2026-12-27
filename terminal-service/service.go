package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const sessionLimit = 40

// browse opens a page in the system browser.
var browse = openPage

// Service runs the sessions. The device program adds the token; other
// devices reach nothing here.
type Service struct {
	token  string
	file   string
	env    []string
	proxy  string // the client's
	shells []shell
	notify func(id string, title, body bilingual)

	mu       sync.Mutex
	settings Settings
	sessions []*session
	layout   json.RawMessage // the view's own, given back when it returns

	linking   sync.Mutex       // one new connection at a time
	links     map[string]*link // for files, by terminal
	transfers []*transfer
	parts     string // folder of uploads taken over from the view
}

func NewService(data, token string, env []string, notify func(id string, title, body bilingual)) *Service {
	file := filepath.Join(data, "settings.json")
	proxy, env := hostProxy(env)
	parts := filepath.Join(data, "uploads")
	os.RemoveAll(parts) // left by a program that was ended
	return &Service{links: map[string]*link{}, parts: parts, token: token, file: file, env: localized(env), proxy: proxy, shells: findShells(), notify: notify,
		settings: loadSettings(file), layout: json.RawMessage("null")}
}

type sessionView struct {
	ID    string `json:"id"`
	Shell string `json:"shell"`
	Kind  string `json:"kind"` // name of the shell
	Name  string `json:"name"`
	Dir   string `json:"dir"`
	Proxy bool   `json:"proxy"`
	// Remote: a server; Keep: what runs there outlives the connection.
	Remote bool `json:"remote"`
	Keep   bool `json:"keep"`
	// Address of the server and name of the session kept there.
	Address string `json:"address,omitempty"`
	Kept    string `json:"kept,omitempty"`
}

func (s *session) view() sessionView {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := sessionView{ID: s.id, Shell: s.shell.ID, Kind: s.shell.Name, Name: s.name, Dir: s.dir, Proxy: s.proxy}
	if h := s.shell.host; h != nil {
		v.Remote, v.Keep, v.Address = true, h.Keep, h.Address
		if h.Port != 0 {
			v.Address += fmt.Sprintf(":%d", h.Port)
		}
		if h.Keep {
			v.Kept = keepName(s.shell.slot)
		}
	}
	return v
}

func (s *Service) state() any {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := []sessionView{}
	for _, x := range s.sessions {
		list = append(list, x.view())
	}
	home, _ := os.UserHomeDir()
	return map[string]any{"shells": s.shells, "sessions": list, "settings": s.settings, "layout": s.layout, "build": systemBuild(), "home": home, "hostProxy": s.proxy, "known": knownHosts()}
}

func (s *Service) find(id string) (*session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := slices.IndexFunc(s.sessions, func(x *session) bool { return x.id == id }); i >= 0 {
		return s.sessions[i], nil
	}
	// Where ssh asks before files can be moved: a terminal like the others.
	for _, l := range s.links {
		if l.prompt.id == id {
			return l.prompt, nil
		}
	}
	return nil, errors.New("终端已关闭")
}

// told shows a notice for a session, if the user wants them.
func (s *Service) told(x *session, text bilingual) {
	s.mu.Lock()
	on := s.settings.Notify
	s.mu.Unlock()
	if !on {
		return
	}
	v := x.view()
	name := asIs(v.Name)
	if v.Name == "" {
		name = both(v.Kind)
		if v.Dir != "" && !v.Remote {
			name.zh += " · " + filepath.Base(v.Dir)
			name.en += " · " + filepath.Base(v.Dir)
		}
	}
	s.notify(x.id, name, text)
}

func (s *Service) after() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return time.Duration(s.settings.After) * time.Second
}

type request struct {
	ID, Shell, Dir, Command, Name, Data, URL string
	From, Again                              string // sessions
	Proxy                                    bool
	Cols, Rows                               int
	At, Size                                 int64
	Path, Transfer                           string
	Replace                                  bool
	IDs                                      []string
	Layout                                   json.RawMessage
	Settings                                 *Settings
}

func size(r request) (int, int) { return min(max(r.Cols, 2), 1000), min(max(r.Rows, 1), 1000) }

func (s *Service) start(r request) (*session, error) {
	s.mu.Lock()
	set, n := s.settings, len(s.sessions)
	s.mu.Unlock()
	if n >= sessionLimit {
		return nil, errors.New("打开的终端太多，请先关掉一些")
	}
	// Connected again: to the same session on the server.
	if r.Again != "" {
		if o, err := s.find(r.Again); err == nil && o.shell.host != nil {
			return s.connect(*o.shell.host, o.shell.slot, r)
		}
	}
	dir := r.Dir
	// Split: beside another session, with its shell and folder.
	if r.From != "" {
		o, err := s.find(r.From)
		if err != nil {
			return nil, err
		}
		if h := o.shell.host; h != nil {
			return s.connect(*h, s.slot(h.ID), r)
		}
		v := o.view()
		r.Shell, r.Proxy = v.Shell, v.Proxy
		if dir = o.t.Dir(); dir == "" {
			dir = v.Dir
		} else if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			dir = v.Dir
		}
	}
	if strings.HasPrefix(r.Shell, hostPrefix) || strings.HasPrefix(r.Shell, knownPrefix) {
		h, err := s.server(r.Shell)
		if err != nil {
			return nil, err
		}
		return s.connect(*h, s.slot(h.ID), r)
	}
	if r.Shell == "" {
		r.Shell = set.Shell
	}
	if len(s.shells) == 0 {
		return nil, errors.New("没有找到可用的 shell")
	}
	sh := s.shells[0]
	if i := slices.IndexFunc(s.shells, func(x shell) bool { return x.ID == r.Shell }); i >= 0 {
		sh = s.shells[i]
	} else if r.Shell != "" && r.Shell != set.Shell {
		return nil, errors.New("找不到这个 shell")
	}
	if dir == "" {
		dir = set.Dir
	}
	home, _ := os.UserHomeDir()
	chosen := dir != ""
	if !chosen {
		dir = home
	}
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() || !filepath.IsAbs(dir) {
		return nil, errors.New("目录不存在：" + dir)
	}
	if sh.opaque {
		at := "~"
		if chosen {
			at = dir
		}
		sh.args = append(slices.Clone(sh.args), "--cd", at)
	}
	proxy := ""
	if r.Proxy {
		if proxy = set.Proxy; proxy == "" {
			proxy = s.proxy
		}
		if proxy == "" {
			return nil, errors.New("还没有代理地址：请在终端的设置里填写，或在 AnyPath 里开启应用内代理")
		}
	}
	x, err := s.launch(sh, dir, proxy, r)
	if err == nil && r.Command != "" {
		go x.Run(r.Command)
	}
	return x, err
}

func (s *Service) connect(h Host, slot int, r request) (*session, error) {
	sh, err := h.shell(slot)
	if err != nil {
		return nil, err
	}
	home, _ := os.UserHomeDir()
	return s.launch(sh, home, "", r)
}

func (s *Service) launch(sh shell, dir, proxy string, r request) (*session, error) {
	cols, rows := size(r)
	t, err := startTerminal(sh, dir, environment(s.env, sh, proxy), cols, rows)
	if err != nil {
		return nil, errors.New("无法启动 " + sh.Name + "：" + err.Error())
	}
	x := newSession(sh, dir, proxy != "", t, s.told, s.after)
	x.name = clip(strings.TrimSpace(r.Name), 64)
	s.mu.Lock()
	s.sessions = append(s.sessions, x)
	s.mu.Unlock()
	return x, nil
}

func (s *Service) drop(id string) {
	s.mu.Lock()
	s.sessions = slices.DeleteFunc(s.sessions, func(x *session) bool { return x.id == id })
	s.mu.Unlock()
	go s.unlink(id)
}

// Stop ends all sessions.
func (s *Service) Stop() {
	s.mu.Lock()
	list := s.sessions
	s.sessions = nil
	s.mu.Unlock()
	var w sync.WaitGroup
	for _, x := range list {
		w.Go(func() { s.unlink(x.id) })
	}
	for _, x := range list {
		w.Go(x.End)
	}
	w.Wait()
}

var ok = map[string]bool{"ok": true}

func (s *Service) operation(ctx context.Context, name string, r request) (any, error) {
	switch name {
	case "open":
		x, err := s.start(r)
		if err != nil {
			return nil, err
		}
		return x.view(), nil
	case "layout":
		if len(r.Layout) > 64<<10 {
			return nil, errors.New("请求无效")
		}
		s.mu.Lock()
		s.layout = r.Layout
		s.mu.Unlock()
		return ok, nil
	case "settings":
		if r.Settings == nil {
			return nil, errors.New("请求无效")
		}
		n := *r.Settings
		if err := n.check(); err != nil {
			return nil, err
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err := n.save(s.file); err != nil {
			return nil, err
		}
		s.settings = n
		return n, nil
	case "watching":
		for _, id := range r.IDs {
			if x, err := s.find(id); err == nil {
				x.watch()
			}
		}
		return ok, nil
	case "keys":
		return findKeys(r.Dir)
	case "known":
		return map[string][]string{"known": knownHosts()}, nil
	case "clipboard":
		text, err := clipboard()
		if len(text) > 1<<20 {
			return nil, errors.New("剪贴板内容太长")
		}
		return map[string]string{"text": text}, err
	case "url":
		address, err := webAddress(r.URL)
		if err != nil {
			return nil, err
		}
		return ok, browse(address)
	case "transfers", "transfers-clear", "transfer-cancel", "transfer-show", "upload-part":
		return s.transferOperation(name, r)
	}
	x, err := s.find(r.ID)
	if err != nil {
		if name == "close" {
			return ok, nil
		}
		return nil, err
	}
	switch name {
	case "files", "files-ready", "files-list", "upload", "download":
		return s.filesOperation(ctx, name, x, r)
	case "read":
		return x.Read(ctx, r.At), nil
	case "input":
		return ok, x.Type(r.Data)
	case "resize":
		cols, rows := size(r)
		return ok, x.t.Resize(cols, rows)
	case "busy":
		x.mu.Lock()
		over := x.over
		x.mu.Unlock()
		// What runs on a server cannot be seen; what is kept there goes on.
		if h := x.shell.host; h != nil {
			moving := s.transferring(x.id)
			return map[string]bool{"busy": !over && !h.Keep || moving, "moving": moving}, nil
		}
		return map[string]bool{"busy": !over && x.t.Busy()}, nil
	case "rename":
		x.mu.Lock()
		x.name = clip(strings.TrimSpace(r.Name), 64)
		x.mu.Unlock()
		return ok, nil
	case "close":
		s.drop(x.id)
		go x.End()
		return ok, nil
	}
	return nil, errors.New("not found")
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hear(r)
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		answer(w, 403, map[string]string{"error": "forbidden"})
		return
	}
	name, local := strings.CutPrefix(r.URL.Path, "/local/")
	if local && r.Method == "GET" && name == "state" {
		answer(w, 200, s.state())
		return
	}
	if !local || r.Method != "POST" {
		answer(w, 404, map[string]string{"error": "not found"})
		return
	}
	var q request
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&q) != nil {
		answer(w, 400, map[string]string{"error": "请求无效"})
		return
	}
	v, err := s.operation(r.Context(), name, q)
	if err != nil {
		answer(w, 400, map[string]string{"error": err.Error()})
		return
	}
	answer(w, 200, v)
}

func answer(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	e := json.NewEncoder(w)
	e.SetEscapeHTML(false)
	e.Encode(v)
}
