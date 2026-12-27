package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Service answers the plugin's view on this computer (/local/) and on the
// account's other devices (/svc/rss/). The device program adds the token
// and has checked that the caller belongs to the account.
type Service struct {
	token string
	cache *Cache
}

func NewService(data, token string) *Service {
	return &Service{token: token, cache: NewCache(data)}
}

// open is replaced in tests.
var open = openPage

type request struct {
	URL    string           `json:"url"`
	ID     string           `json:"id"`
	URLs   []string         `json:"urls"`
	Have   map[string]int64 `json:"have"` // what the view has: address → rev
	Force  bool             `json:"force"`
	Words  string           `json:"words"`
	Locale string           `json:"locale"` // 界面语言，搜索时用
}

type feedState struct {
	URL     string `json:"url"`
	Title   string `json:"title"`
	Site    string `json:"site"`
	At      int64  `json:"at"`
	Error   string `json:"error,omitempty"`
	Rev     int64  `json:"rev"`
	Pending bool   `json:"pending,omitempty"`
	Items   []Item `json:"items,omitempty"` // left out when the view has them
	More    bool   `json:"more,omitempty"`  // changed, ask again
}

const (
	maxURLs   = 200
	replySize = 2 << 20 // the host passes at most 4 MiB
)

var done = map[string]bool{"ok": true}

func (s *Service) feeds(r request, lan bool) (any, error) {
	if len(r.URLs) > maxURLs {
		return nil, errors.New("最多 200 个订阅")
	}
	out := []feedState{}
	size := 0
	for _, address := range r.URLs {
		clean, err := webAddress(address)
		if err != nil || clean != address {
			out = append(out, feedState{URL: address, Error: "网址无效"})
			continue
		}
		e, err := s.cache.want(address, lan, r.Force)
		if err != nil {
			out = append(out, feedState{URL: address, Error: err.Error()})
			continue
		}
		f := feedState{URL: address, Title: e.Title, Site: e.Site, At: e.At, Error: e.Error, Rev: e.Rev, Pending: e.busy}
		if e.Rev != 0 && r.Have[address] != e.Rev {
			if size > replySize {
				f.More, f.Rev = true, 0
			} else {
				f.Items = e.Items
				for _, i := range e.Items {
					size += len(i.Title) + len(i.Link) + len(i.Author) + len(i.Summary) + 100
				}
			}
		}
		out = append(out, f)
	}
	return map[string]any{"feeds": out}, nil
}

func (s *Service) operation(ctx context.Context, name string, body []byte, lan bool) (any, error) {
	var r request
	if json.Unmarshal(body, &r) != nil {
		return nil, errors.New("请求无效")
	}
	switch name {
	case "feeds":
		return s.feeds(r, lan)
	case "item":
		html, base, err := s.cache.Item(r.URL, r.ID)
		return map[string]string{"html": html, "base": base}, err
	case "find":
		return s.cache.fetch.Find(ctx, r.URL, lan)
	case "peek":
		return s.cache.fetch.Peek(ctx, r.URL, lan)
	case "search":
		return s.cache.fetch.Search(ctx, r.Words, r.Locale)
	case "open":
		if !lan {
			break
		}
		u, err := url.Parse(r.URL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, errors.New("网址无效")
		}
		if open(u.String()) != nil {
			return nil, errors.New("打不开浏览器")
		}
		return done, nil
	}
	return nil, errors.New("没有这个操作")
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name, lan := strings.CutPrefix(r.URL.Path, "/local/")
	ok := lan
	if !lan {
		name, ok = strings.CutPrefix(r.URL.Path, "/svc/rss/")
	}
	if !ok || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		http.Error(w, "forbidden", 403)
		return
	}
	reply := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	if r.Method != "POST" {
		reply(405, map[string]string{"error": "请求无效"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	var v any
	if err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
		v, err = s.operation(ctx, name, body, lan)
		cancel()
	}
	if err != nil {
		reply(400, map[string]string{"error": err.Error()})
		return
	}
	reply(200, v)
}
