package main

import (
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

// Service starts apps through the proxy. Its settings are served on
// /local/, which only this machine's view reaches; it publishes nothing to
// other devices.
type Service struct {
	data  string
	token string
	store *Store
	sys   System
	// quitWait is how long a quitting application gets.
	quitWait time.Duration
}

func NewService(data, token string, sys System) (*Service, error) {
	store, err := OpenStore(data)
	if err != nil {
		return nil, err
	}
	return &Service{data: data, token: token, store: store, sys: sys, quitWait: 10 * time.Second}, nil
}

// launcherName is the copy of this program that shortcuts run.
func launcherName() string {
	if runtime.GOOS == "windows" {
		return "launcher.exe"
	}
	return "launcher"
}

func (s *Service) launcher() string {
	return filepath.Join(s.data, "bin", launcherName())
}

// Install copies the running program to a path that survives upgrades:
// the host keeps each version of the program under a different name.
func (s *Service) Install() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	to := s.launcher()
	if self == to {
		return nil
	}
	b, err := os.ReadFile(self)
	if err != nil {
		return err
	}
	if old, err := os.ReadFile(to); err == nil && string(old) == string(b) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(to), 0700); err != nil {
		return err
	}
	tmp := to + ".new"
	if err := os.WriteFile(tmp, b, 0700); err != nil {
		return err
	}
	return os.Rename(tmp, to)
}

var (
	errNoProxy = errors.New("还没有代理地址，请先在 AnyPath 的「代理启动」里填写")
	errRunning = errors.New("应用已在运行，需要退出后重新打开才会走代理。未保存的内容可能丢失")
)

// Launch starts an app through the proxy. An application that runs without
// it is only restarted when restart is set; otherwise errRunning.
func (s *Service) Launch(id string, restart bool) error {
	a, ok := s.store.App(id)
	if !ok {
		return errors.New("这个应用已从「代理启动」中移除")
	}
	// Never start without a proxy: the point is not to connect directly.
	proxy, _ := s.store.Proxy()
	if proxy == "" {
		return errNoProxy
	}
	if a.Kind == "app" {
		if _, err := os.Stat(a.Path); err != nil {
			return errors.New("找不到应用：" + a.Path)
		}
		// A failed check counts as not running: the start still goes
		// through the proxy.
		lines, _ := s.sys.Running(a)
		if len(lines) > 0 && !(a.Flag && proxied(lines, proxyFlag(proxy))) {
			if !restart {
				return errRunning
			}
			if err := s.quit(a); err != nil {
				return err
			}
		}
	}
	return s.sys.Start(a, proxy, s.data)
}

func (s *Service) quit(a App) error {
	if err := s.sys.Quit(a); err != nil {
		return err
	}
	for end := time.Now().Add(s.quitWait); ; time.Sleep(s.quitWait / 40) {
		if lines, _ := s.sys.Running(a); len(lines) == 0 {
			return nil
		}
		if time.Now().After(end) {
			return errors.New("应用没有退出，请手动退出后再试")
		}
	}
}

// Run is a shortcut being opened: no view, so it asks and reports through
// system dialogs.
func (s *Service) Run(id string) {
	err := s.Launch(id, false)
	if errors.Is(err, errRunning) {
		a, _ := s.store.App(id)
		if !s.sys.Confirm(both("「%s」已在运行，需要退出后重新打开才会走代理。未保存的内容可能丢失。", a.Name).said(), say("退出并重新打开")) {
			return
		}
		err = s.Launch(id, true)
	}
	if err != nil {
		s.sys.Alert(say(err.Error()))
	}
}

func (s *Service) shortcut(a App) error {
	path, err := s.sys.Shortcut(a, s.launcher())
	if err != nil {
		return err
	}
	return s.store.SetShortcut(a.ID, path)
}

func (s *Service) unshortcut(a App) error {
	if a.Shortcut == "" {
		return nil
	}
	if err := s.sys.Unshortcut(a.Shortcut); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return s.store.SetShortcut(a.ID, "")
}

// icon is an app's icon as a data URL, or "" when it has none. Getting it
// takes a moment, so it is kept until the app changes.
func (s *Service) icon(a App) string {
	file := filepath.Join(s.data, "icons", a.ID+".png")
	b, err := os.ReadFile(file)
	if err != nil {
		if b, err = s.sys.Icon(a); err != nil || len(b) > 1<<20 || !strings.HasPrefix(string(b), "\x89PNG") {
			// Remembered as well: asking again would not help.
			b = nil
		}
		if os.MkdirAll(filepath.Dir(file), 0700) == nil {
			os.WriteFile(file, b, 0600)
		}
	}
	if len(b) == 0 {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(b)
}

func (s *Service) forgetIcon(id string) {
	os.Remove(filepath.Join(s.data, "icons", id+".png"))
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, err error) {
	reply(w, status, map[string]any{"error": err.Error(), "running": errors.Is(err, errRunning)})
}

func (s *Service) state() map[string]any {
	c := s.store
	c.mu.Lock()
	own, host := c.c.Proxy, c.c.Seen
	c.mu.Unlock()
	apps := c.Apps()
	// Apps added before they were recognised as Chromium, or by hand,
	// may lack the flag; the view offers to add it.
	missing := []string{}
	for _, a := range apps {
		if a.Kind == "app" && !a.Flag && s.sys.Chromium(a.Path, a.Args) {
			missing = append(missing, a.ID)
		}
	}
	return map[string]any{"platform": runtime.GOOS, "proxy": map[string]string{"own": own, "host": host}, "apps": apps, "flagMissing": missing}
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.token == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	path, ok := strings.CutPrefix(r.URL.Path, "/local/")
	if !ok {
		http.NotFound(w, r)
		return
	}
	if err := s.store.Hear(r); err != nil {
		fail(w, 500, err)
		return
	}
	var in struct {
		App
		Address string `json:"address"`
		Restart bool   `json:"restart"`
	}
	if r.Method != http.MethodGet {
		b, err := io.ReadAll(io.LimitReader(r.Body, 1<<16))
		if err != nil || (len(b) > 0 && json.Unmarshal(b, &in) != nil) {
			fail(w, 400, errors.New("请求无效"))
			return
		}
	}
	parts := strings.Split(path, "/")
	route := r.Method + " " + parts[0]
	if len(parts) > 1 {
		route += "/*"
	}
	if len(parts) > 2 {
		route += "/" + parts[2]
	}
	var a App
	if len(parts) > 1 {
		if a, ok = s.store.App(parts[1]); !ok {
			fail(w, 404, errors.New("没有这个应用"))
			return
		}
	}
	var err error
	switch route {
	case "GET state":
	case "GET installed":
		found, err := s.sys.Installed()
		if err != nil {
			fail(w, 500, err)
			return
		}
		sort.Slice(found, func(i, j int) bool { return strings.ToLower(found[i].Name) < strings.ToLower(found[j].Name) })
		if found == nil {
			found = []Found{}
		}
		reply(w, 200, found)
		return
	case "POST inspect":
		// Tells the form whether a typed path looks like Chromium.
		reply(w, 200, map[string]bool{"flag": s.sys.Chromium(strings.TrimSpace(in.Path), in.Args)})
		return
	case "GET apps/*/icon":
		reply(w, 200, map[string]string{"icon": s.icon(a)})
		return
	case "PUT proxy":
		err = s.store.SetProxy(in.Address)
	case "POST apps":
		in.App.ID = ""
		_, err = s.store.Put(in.App)
	case "PUT apps/*":
		in.App.ID = a.ID
		var saved App
		// A shortcut carries the name; make it again under the new one.
		if saved, err = s.store.Put(in.App); err == nil {
			s.forgetIcon(a.ID)
		}
		if err == nil && a.Shortcut != "" && saved.Name != a.Name {
			if err = s.unshortcut(a); err == nil {
				err = s.shortcut(saved)
			}
		}
	case "DELETE apps/*":
		if err = s.unshortcut(a); err == nil {
			err = s.store.Remove(a.ID)
			s.forgetIcon(a.ID)
		}
	case "POST apps/*/launch":
		err = s.Launch(a.ID, in.Restart)
	case "POST apps/*/shortcut":
		err = s.shortcut(a)
	case "DELETE apps/*/shortcut":
		err = s.unshortcut(a)
	default:
		http.NotFound(w, r)
		return
	}
	if errors.Is(err, errRunning) {
		fail(w, 409, err)
	} else if err != nil {
		fail(w, 400, err)
	} else {
		reply(w, 200, s.state())
	}
}
