package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

type Settings struct {
	Sites []string `json:"sites"` // compared on both routes
	DNS   string   `json:"dns"`   // the user's own server
	Speed string   `json:"speed"` // the user's own download
	All   bool     `json:"all"`   // measure without a limit of traffic
}

var defaultSites = []string{"https://www.baidu.com", "https://www.aliyun.com", "https://github.com", "https://www.google.com", "https://www.youtube.com", "https://www.cloudflare.com", "https://claude.ai", "https://chatgpt.com"}

// Service answers the plugin's view on this computer.
type Service struct {
	token string
	file  string

	mu       sync.Mutex
	settings Settings
	broken   error
	speed    *speed
}

func NewService(data, token string) *Service {
	s := &Service{token: token, file: filepath.Join(data, "nettools.json")}
	b, err := os.ReadFile(s.file)
	if err == nil && json.Unmarshal(b, &s.settings) != nil {
		s.broken = errors.New("保存的设置已损坏：" + s.file)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		s.broken = err
	}
	if s.settings.Sites == nil {
		s.settings.Sites = defaultSites
	}
	return s
}

func (s *Service) save(next Settings) error {
	if s.broken != nil {
		return s.broken
	}
	b, _ := json.Marshal(next)
	err := os.MkdirAll(filepath.Dir(s.file), 0700)
	if err == nil {
		err = os.WriteFile(s.file+".tmp", b, 0600)
	}
	if err == nil {
		err = os.Rename(s.file+".tmp", s.file)
	}
	if err != nil {
		return errors.New("无法保存：" + err.Error())
	}
	s.settings = next
	return nil
}

type address struct {
	Name string `json:"name"`
	IP   string `json:"ip"`
}

// addresses lists the addresses of this computer that others could use.
func addresses() []address {
	out := []address{}
	list, _ := net.Interfaces()
	for _, i := range list {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		all, _ := i.Addrs()
		for _, a := range all {
			if n, ok := a.(*net.IPNet); ok && !n.IP.IsLinkLocalUnicast() {
				out = append(out, address{i.Name, n.IP.String()})
			}
		}
	}
	// IPv4 first: that is what people look for.
	slices.SortStableFunc(out, func(a, b address) int {
		return strings.Count(a.IP, ":") - strings.Count(b.IP, ":")
	})
	return out
}

type request struct {
	Proxy  bool // which route
	Place  string
	URL    string
	Host   string
	Name   string
	Type   string
	Server string
	Point  string
	Lang   string
	Settings
}

var done = map[string]bool{"ok": true}

func (s *Service) operation(ctx context.Context, name string, body []byte) (any, error) {
	var r request
	if json.Unmarshal(body, &r) != nil {
		return nil, errors.New("请求无效")
	}
	if r.Proxy && proxyAddress() == "" {
		return nil, errors.New("没有设置代理")
	}
	switch name {
	case "exit":
		return exitIP(ctx, r.Proxy, r.Place)
	case "site":
		u, err := webAddress(r.URL)
		if err != nil {
			return nil, err
		}
		return visit(ctx, r.Proxy, u), nil
	case "ping":
		return ping(ctx, r.Host)
	case "ip":
		return ipInfo(ctx, r.Host, r.Lang)
	case "dns":
		return lookup(ctx, r.Server, r.Name, r.Type)
	case "settings":
		next := Settings{Sites: []string{}, All: r.All}
		for _, text := range r.Sites {
			u, err := webAddress(text)
			if err != nil {
				return nil, err
			}
			if !slices.Contains(next.Sites, u) {
				next.Sites = append(next.Sites, u)
			}
		}
		if len(next.Sites) > 20 {
			return nil, errors.New("最多比较 20 个网站")
		}
		if r.DNS != "" {
			server, err := dnsServer(r.DNS)
			if err != nil {
				return nil, err
			}
			next.DNS = server
		}
		if r.Speed != "" {
			u, err := webAddress(r.Speed)
			if err != nil {
				return nil, err
			}
			next.Speed = u
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		return done, s.save(next)
	case "speed/start":
		s.mu.Lock()
		defer s.mu.Unlock()
		at, err := speedPoint(r.Point, s.settings.Speed, s.settings.All)
		if err != nil {
			return nil, err
		}
		if at.proxy && proxyAddress() == "" {
			return nil, errors.New("没有设置代理")
		}
		if s.speed != nil {
			s.speed.cancel()
		}
		s.speed = startSpeed(at)
		return s.speed.state(), nil
	case "speed/state", "speed/stop":
		s.mu.Lock()
		run := s.speed
		s.mu.Unlock()
		if run == nil {
			return nil, errors.New("没有在测速")
		}
		if name == "speed/stop" {
			run.cancel()
		}
		return run.state(), nil
	}
	return nil, errors.New("没有这个操作")
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name, local := strings.CutPrefix(r.URL.Path, "/local/")
	if !local || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		http.Error(w, "forbidden", 403)
		return
	}
	reply := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	if name == "state" && r.Method == "GET" {
		s.mu.Lock()
		out := map[string]any{"proxy": proxyAddress(), "addresses": addresses(), "settings": s.settings, "defaults": defaultSites}
		s.mu.Unlock()
		reply(200, out)
		return
	}
	if r.Method != "POST" {
		reply(405, map[string]string{"error": "请求无效"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	var v any
	if err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		v, err = s.operation(ctx, name, body)
		cancel()
	}
	if err != nil {
		reply(400, map[string]string{"error": err.Error()})
		return
	}
	reply(200, v)
}
