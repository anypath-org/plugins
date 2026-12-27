package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type Service struct {
	token  string
	store  *Store
	server *server
	client *client
}

func NewService(data, token, peers, peersToken string) *Service {
	store := NewStore(data)
	s := &Service{token: token, store: store, server: &server{store: store, links: map[string]*link{}}, client: newClient(store, peers, peersToken)}
	go s.server.watch()
	s.client.Restore()
	return s
}

// open is replaced in tests.
var open = openPage

type offerState struct {
	Offer
	Open int `json:"open"` // connections right now
}

func (s *Service) state() (any, error) {
	offers, err := s.store.Offers()
	if err != nil {
		return nil, err
	}
	uses, err := s.client.States()
	if err != nil {
		return nil, err
	}
	list := []offerState{}
	for _, o := range offers {
		list = append(list, offerState{o, s.server.count(o.ID)})
	}
	return map[string]any{"offers": list, "uses": uses}, nil
}

// shared is what other devices may know: not where a port leads.
type shared struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
	Port int    `json:"port"` // only as a proposal for the port over there
}

func (s *Service) shared() (any, error) {
	offers, err := s.store.Offers()
	if err != nil {
		return nil, errors.New("对方的设置读不出来")
	}
	out := []shared{}
	for _, o := range offers {
		port, _ := strconv.Atoi(o.Target[strings.LastIndex(o.Target, ":")+1:])
		out = append(out, shared{o.ID, o.Name, o.Kind, port})
	}
	return out, nil
}

// theirs asks another device what it opened.
func (s *Service) theirs(ctx context.Context, device string) (any, error) {
	if !deviceID.MatchString(device) {
		return nil, errors.New("请求无效")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	resp, err := s.client.request(ctx, "GET", device, "offers", nil)
	if err != nil {
		return nil, errors.New("连不上对方设备")
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return nil, errors.New("连不上对方设备")
	}
	if resp.StatusCode != 200 {
		return nil, errors.New(reason(resp.StatusCode, strings.TrimSpace(string(b))))
	}
	out := struct {
		Offers []shared `json:"offers"`
		Route  string   `json:"route"`
	}{Route: resp.Header.Get("X-AnyPath-Route")}
	if json.Unmarshal(b, &out.Offers) != nil {
		return nil, errors.New("对方没有正常回答")
	}
	return out, nil
}

var done = map[string]bool{"ok": true}

func (s *Service) operation(ctx context.Context, name string, body []byte) (any, error) {
	var r struct {
		Offer
		Use Use `json:"use"`
	}
	if len(body) > 0 && json.Unmarshal(body, &r) != nil {
		return nil, errors.New("请求无效")
	}
	switch name {
	case "state":
		return s.state()
	case "offer":
		return s.store.AddOffer(r.Offer)
	case "withdraw":
		err := s.store.RemoveOffer(r.ID)
		s.server.drop()
		return done, err
	case "theirs":
		return s.theirs(ctx, r.Use.Device)
	case "use":
		return s.client.Use(r.Use)
	case "stop":
		return done, s.client.Stop(r.Use.Device, r.Use.Offer)
	case "browse":
		// Only addresses of ports opened here.
		uses, err := s.client.States()
		if err != nil {
			return nil, err
		}
		for _, u := range uses {
			if u.Device == r.Use.Device && u.Offer == r.Use.Offer && (u.Kind == "http" || u.Kind == "https") {
				if open(u.Kind+"://127.0.0.1:"+strconv.Itoa(u.Port)+"/") != nil {
					return nil, errors.New("打不开浏览器")
				}
				return done, nil
			}
		}
		return nil, errors.New("这个端口没有打开")
	}
	return nil, errors.New("没有这个操作")
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		http.Error(w, "forbidden", 403)
		return
	}
	reply := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	if name, ok := strings.CutPrefix(r.URL.Path, "/local/"); ok {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
		var v any
		if err == nil {
			v, err = s.operation(r.Context(), name, body)
		}
		if err != nil {
			reply(400, map[string]string{"error": err.Error()})
			return
		}
		reply(200, v)
		return
	}
	// Only devices of the account, not its sessions in a browser.
	peer := r.Header.Get("X-AnyPath-Peer")
	if !deviceID.MatchString(peer) {
		http.Error(w, "只有设备可以使用", 403)
		return
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /svc/forward/offers":
		v, err := s.shared()
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		reply(200, v)
	case "GET /svc/forward/connect":
		s.server.connect(w, r, peer)
	case "POST /svc/forward/up":
		s.server.up(w, r, peer)
	default:
		http.NotFound(w, r)
	}
}
