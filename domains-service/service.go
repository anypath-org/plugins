package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Service answers the plugin's view on this computer. The device program
// adds the token; other devices reach nothing here.
type Service struct {
	token  string
	store  *Store
	broken error // the saved file could not be read
	lookup *lookup
	prices *prices

	mu     sync.Mutex
	recent map[string]Result
}

// transport is replaced in tests.
var transport = func() http.RoundTripper {
	return &http.Transport{Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: 8 * time.Second, MaxIdleConnsPerHost: 4, IdleConnTimeout: time.Minute, ForceAttemptHTTP2: true}
}

func NewService(data, token string) *Service {
	store, err := NewStore(data)
	client := &http.Client{Transport: transport(), Timeout: 25 * time.Second, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if r.URL.Scheme != "https" || len(via) > 3 {
			return http.ErrUseLastResponse
		}
		return nil
	}}
	return &Service{token: token, store: store, broken: err, lookup: newLookup(client), prices: newPrices(client), recent: map[string]Result{}}
}

// open is replaced in tests.
var open = openPage

const fresh = 10 * time.Minute

func (s *Service) check(ctx context.Context, n Name, again bool) Result {
	s.mu.Lock()
	r, have := s.recent[n.ASCII]
	s.mu.Unlock()
	if have && !again && time.Since(time.UnixMilli(r.At)) < fresh {
		return r
	}
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	r = s.lookup.check(ctx, n)
	if r.Status != Unknown {
		s.mu.Lock()
		if len(s.recent) > 5000 {
			clear(s.recent)
		}
		s.recent[n.ASCII] = r
		s.mu.Unlock()
		s.store.Keep(n, r)
	}
	return r
}

type request struct {
	Text      string
	Suffix    string
	Suffixes  []string
	Registrar string
	Order     string
	Again     bool
	On        bool
}

var done = map[string]bool{"ok": true}

var errUnknown = errors.New("没有这个操作")

func (s *Service) operation(ctx context.Context, name string, body []byte) (any, error) {
	var r request
	if json.Unmarshal(body, &r) != nil {
		return nil, errors.New("请求无效")
	}
	switch name {
	case "expand":
		return expand(r.Text, s.store.Get().Suffixes)
	case "check":
		n, err := parseName(r.Text)
		if err != nil {
			return nil, err
		}
		return s.check(ctx, n, r.Again), nil
	case "prices":
		suffix, err := parseSuffix(r.Suffix)
		if err != nil {
			return nil, err
		}
		return s.prices.of(ctx, suffix)
	case "coupons":
		suffix, err := parseSuffix(r.Suffix)
		if err != nil {
			return nil, err
		}
		return s.prices.coupon(ctx, suffix, r.Registrar, r.Order)
	case "open":
		suffix, err := parseSuffix(r.Suffix)
		if err != nil {
			return nil, err
		}
		address, err := s.prices.website(ctx, suffix, r.Registrar)
		if err != nil {
			return nil, err
		}
		if open(address) != nil {
			return nil, errors.New("打不开浏览器")
		}
		return done, nil
	}
	if s.broken != nil {
		return nil, s.broken
	}
	switch name {
	case "favorite":
		n, err := parseName(r.Text)
		if err != nil {
			return nil, err
		}
		s.mu.Lock()
		last, have := s.recent[n.ASCII]
		s.mu.Unlock()
		if !have {
			last = Result{Status: Unknown}
		}
		return done, s.store.Favorite(n, last, r.On)
	case "suffixes":
		return done, s.store.SetSuffixes(r.Suffixes)
	}
	return nil, errUnknown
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
		out := struct {
			saved
			Error string `json:"error,omitempty"`
		}{saved: s.store.Get()}
		if s.broken != nil {
			out.Error = s.broken.Error()
		}
		reply(200, out)
		return
	}
	if r.Method != "POST" {
		reply(405, map[string]string{"error": "请求无效"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256<<10))
	var v any
	if err == nil {
		v, err = s.operation(r.Context(), name, body)
	}
	if err != nil {
		reply(400, map[string]string{"error": err.Error()})
		return
	}
	reply(200, v)
}
