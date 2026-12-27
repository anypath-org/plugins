package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	home   = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	laptop = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// pair is two devices and the way between them. As behind a space's server
// on the "server" route, a request body arrives only once complete.
type pair struct {
	t            *testing.T
	home, laptop *Service
	route        atomic.Value
	down         atomic.Bool
	posts        atomic.Int64
	dir          string
	peers        string
}

func newPair(t *testing.T, route string) *pair {
	p := &pair{t: t, dir: t.TempDir()}
	p.route.Store(route)
	var homeAt string
	way := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rest, ok := strings.CutPrefix(r.URL.Path, "/d/"+home+"/")
		if !ok || r.Header.Get("X-AnyPath-Token") != "peers" || p.down.Load() {
			http.Error(w, "设备未连接", 502)
			return
		}
		route := p.route.Load().(string)
		if r.Method == "POST" {
			p.posts.Add(1)
			if route == "server" {
				b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
				if err != nil {
					http.Error(w, "too big", 413)
					return
				}
				r.Body = io.NopCloser(bytes.NewReader(b))
				r.ContentLength = int64(len(b))
			}
		}
		u, _ := url.Parse("http://" + homeAt)
		(&httputil.ReverseProxy{FlushInterval: -1, ErrorLog: log.New(io.Discard, "", 0), Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(u)
			pr.Out.URL.Path = "/svc/" + rest
			pr.Out.Header.Set("X-AnyPath-Token", "home")
			pr.Out.Header.Set("X-AnyPath-Peer", laptop)
		}, ModifyResponse: func(r *http.Response) error { r.Header.Set("X-AnyPath-Route", route); return nil }}).ServeHTTP(w, r)
	}))
	p.peers = way.URL
	p.home = NewService(t.TempDir(), "home", "", "")
	at := httptest.NewServer(p.home)
	homeAt = at.Listener.Addr().String()
	p.laptop = NewService(p.dir, "laptop", way.URL, "peers")
	t.Cleanup(func() {
		p.laptop.client.closeAll()
		way.CloseClientConnections()
		at.CloseClientConnections()
		way.Close()
		at.Close()
	})
	return p
}

func (c *client) closeAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, l := range c.open {
		l.cancel()
		l.ln.Close()
		delete(c.open, k)
	}
}

// offer opens a target at home and uses it on the laptop.
func (p *pair) offer(target string) (Offer, string) {
	p.t.Helper()
	o, err := p.home.store.AddOffer(Offer{Kind: "http", Target: target})
	if err != nil {
		p.t.Fatal(err)
	}
	u, err := p.laptop.client.Use(Use{Device: home, Offer: o.ID, Kind: "http"})
	if err != nil {
		p.t.Fatal(err)
	}
	return o, fmt.Sprintf("127.0.0.1:%d", u.Port)
}

func listen(t *testing.T, serve func(*net.TCPConn)) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); serve(c.(*net.TCPConn)) }()
		}
	}()
	return ln.Addr().String()
}

func dialT(t *testing.T, at string) *net.TCPConn {
	c, err := net.Dial("tcp", at)
	if err != nil {
		t.Fatal(err)
	}
	c.SetDeadline(time.Now().Add(20 * time.Second))
	t.Cleanup(func() { c.Close() })
	return c.(*net.TCPConn)
}

func routes(t *testing.T, f func(t *testing.T, p *pair)) {
	for _, route := range []string{"direct", "server"} {
		t.Run(route, func(t *testing.T) { t.Parallel(); f(t, newPair(t, route)) })
	}
}

// Both directions at once, the sender closing its side first.
func TestDataBothWays(t *testing.T) {
	routes(t, func(t *testing.T, p *pair) {
		got := make(chan []byte, 1)
		size := 60 << 20 // more than one request holds
		if p.route.Load() == "server" {
			size = 9 << 20
		}
		back := make([]byte, size/2+123)
		rand.Read(back)
		at := listen(t, func(c *net.TCPConn) {
			var wrote sync.WaitGroup
			wrote.Go(func() { c.Write(back); c.CloseWrite() })
			defer wrote.Wait()
			h := sha256.New()
			io.Copy(h, c)
			got <- h.Sum(nil)
		})
		_, here := p.offer(at)
		out := make([]byte, size)
		rand.Read(out)
		c := dialT(t, here)
		go func() { c.Write(out); c.CloseWrite() }()
		in, err := io.ReadAll(c)
		if err != nil || !bytes.Equal(in, back) {
			t.Fatal(len(in), err)
		}
		if want := sha256.Sum256(out); !bytes.Equal(<-got, want[:]) {
			t.Fatal("what was sent arrived changed")
		}
		if p.route.Load() == "direct" && p.posts.Load() > 5 {
			t.Errorf("%d requests on a direct route", p.posts.Load())
		}
	})
}

// The answer comes after the question's end, and answers go back and forth.
func TestTalking(t *testing.T) {
	routes(t, func(t *testing.T, p *pair) {
		at := listen(t, func(c *net.TCPConn) {
			in := bufio.NewReader(c)
			for {
				line, err := in.ReadString('\n')
				if err != nil {
					io.WriteString(c, "bye")
					return
				}
				io.WriteString(c, strings.ToUpper(line))
			}
		})
		_, here := p.offer(at)
		var wait sync.WaitGroup
		for i := range 30 {
			wait.Go(func() {
				c := dialT(t, here)
				in := bufio.NewReader(c)
				for k := range 20 {
					fmt.Fprintf(c, "hello %d %d\n", i, k)
					if s, err := in.ReadString('\n'); s != fmt.Sprintf("HELLO %d %d\n", i, k) {
						t.Errorf("%q %v", s, err)
						return
					}
				}
				c.CloseWrite()
				if b, err := io.ReadAll(in); string(b) != "bye" || err != nil {
					t.Errorf("%q %v", b, err)
				}
			})
		}
		wait.Wait()
		for i := 0; p.home.server.count(first(p)) > 0; i++ {
			if i > 200 {
				t.Fatal("links left behind")
			}
			time.Sleep(10 * time.Millisecond)
		}
	})
}

func first(p *pair) string {
	l, _ := p.home.store.Offers()
	return l[0].ID
}

// The target answers and is gone; a slow reader still gets everything.
func TestSlowReader(t *testing.T) {
	routes(t, func(t *testing.T, p *pair) {
		const size = 6 << 20
		_, here := p.offer(listen(t, func(c *net.TCPConn) { c.Write(make([]byte, size)) }))
		c := dialT(t, here)
		c.CloseWrite()
		b := make([]byte, 200<<10)
		n := 0
		for {
			k, err := c.Read(b)
			n += k
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatal(n, err)
			}
			time.Sleep(2 * time.Millisecond)
		}
		if n != size {
			t.Fatal(n)
		}
	})
}

func TestWebSite(t *testing.T) {
	routes(t, func(t *testing.T, p *pair) {
		site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			fmt.Fprintf(w, "%s %s %d", r.Method, r.URL.Path, len(b))
		}))
		defer site.Close()
		_, here := p.offer(site.Listener.Addr().String())
		for i := range 5 {
			resp, err := http.Post(fmt.Sprintf("http://%s/x%d", here, i), "", bytes.NewReader(make([]byte, 700_000)))
			if err != nil {
				t.Fatal(err)
			}
			b, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if string(b) != fmt.Sprintf("POST /x%d 700000", i) {
				t.Fatal(string(b))
			}
		}
	})
}

// isCut: the program sees a failure, not a proper end.
func isCut(c net.Conn) bool {
	_, err := io.ReadAll(c)
	var late net.Error
	return err != nil && !(errors.As(err, &late) && late.Timeout())
}

func TestCuts(t *testing.T) {
	routes(t, func(t *testing.T, p *pair) {
		at := listen(t, func(c *net.TCPConn) {
			b := make([]byte, 1)
			io.ReadFull(c, b)
			c.Write([]byte("half"))
			if b[0] == 'r' {
				time.Sleep(50 * time.Millisecond)
				c.SetLinger(0)
				return
			}
			io.Copy(io.Discard, c)
		})
		o, here := p.offer(at)
		c := dialT(t, here)
		c.Write([]byte("r"))
		if !isCut(c) {
			t.Error("a reset target looked like a proper end")
		}
		// Taking the port back ends what is open.
		c = dialT(t, here)
		c.Write([]byte("w"))
		io.ReadFull(c, make([]byte, 4))
		start := time.Now()
		if err := p.home.store.RemoveOffer(o.ID); err != nil { // as the command line does
			t.Fatal(err)
		}
		if !isCut(c) || time.Since(start) > 5*time.Second {
			t.Error("a withdrawn port stayed open", time.Since(start))
		}
		if !isCut(dialT(t, here)) {
			t.Error("a withdrawn port still answers")
		}
		if s, _ := p.laptop.client.States(); s[0].Error != "对方已不再开放这个端口" {
			t.Errorf("%+v", s)
		}
	})
}

func TestStopAndRestore(t *testing.T) {
	p := newPair(t, "direct")
	at := listen(t, func(c *net.TCPConn) { io.Copy(c, c) })
	o, here := p.offer(at)
	c := dialT(t, here)
	c.Write([]byte("x"))
	io.ReadFull(c, make([]byte, 1))
	s, _ := p.laptop.client.States()
	if len(s) != 1 || s[0].Open != 1 || s[0].Moved != 2 || s[0].Route != "direct" || s[0].Error != "" {
		t.Fatalf("%+v", s)
	}
	port := s[0].Port
	// The program starts again; the port is the same. The other device is
	// away for a while and needs nothing done when it returns.
	p.laptop.client.closeAll()
	if !isCut(c) {
		t.Error("still open")
	}
	p.down.Store(true)
	p.laptop = NewService(p.dir, "laptop", p.peers, "peers")
	if s, _ = p.laptop.client.States(); s[0].Port != port {
		t.Fatalf("%+v", s)
	}
	isCut(dialT(t, here))
	if s, _ = p.laptop.client.States(); s[0].Error != "连不上对方设备" {
		t.Fatalf("%+v", s)
	}
	p.down.Store(false)
	c = dialT(t, here)
	c.Write([]byte("y"))
	if _, err := io.ReadFull(c, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	// Its port taken meanwhile: another one.
	p.laptop.client.closeAll()
	var busy net.Listener
	for range 50 {
		if busy, _ = net.Listen("tcp", here); busy != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if busy == nil {
		t.Fatal("port not released")
	}
	defer busy.Close()
	p.laptop = NewService(p.dir, "laptop", p.peers, "peers")
	if s, _ = p.laptop.client.States(); s[0].Port == port || s[0].Port == 0 {
		t.Fatalf("%+v", s)
	}
	if err := p.laptop.client.Stop(home, o.ID); err != nil {
		t.Fatal(err)
	}
	if c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", s[0].Port)); err == nil {
		c.Close()
		t.Error("still listening")
	}
	if s, _ = p.laptop.client.States(); len(s) != 0 {
		t.Fatalf("%+v", s)
	}
}

func TestIdle(t *testing.T) {
	old := heartbeat
	heartbeat = 20 * time.Millisecond
	defer func() { heartbeat = old }()
	p := newPair(t, "direct")
	_, here := p.offer(listen(t, func(c *net.TCPConn) { io.Copy(c, c) }))
	c := dialT(t, here)
	time.Sleep(300 * time.Millisecond)
	c.Write([]byte("still"))
	b := make([]byte, 5)
	if _, err := io.ReadFull(c, b); err != nil || string(b) != "still" {
		t.Fatal(string(b), err)
	}
	c.Close()
	for i := 0; p.home.server.count(first(p)) > 0; i++ {
		if i > 200 {
			t.Fatal("link left behind")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestWhoMayDoWhat(t *testing.T) {
	p := newPair(t, "direct")
	o, _ := p.offer(listen(t, func(c *net.TCPConn) { io.Copy(c, c) }))
	at := httptest.NewServer(p.home)
	defer at.Close()
	do := func(method, path, token, peer string) (int, string, *http.Response) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		t.Cleanup(cancel)
		r, _ := http.NewRequestWithContext(ctx, method, at.URL+path, nil)
		r.Header.Set("X-AnyPath-Token", token)
		r.Header.Set("X-AnyPath-Peer", peer)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(path, "connect?to="+o.ID) && resp.StatusCode == 200 {
			return 200, "", resp
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, string(b), resp
	}
	if s, _, _ := do("GET", "/svc/forward/offers", "bad", laptop); s != 403 {
		t.Error(s)
	}
	for _, peer := range []string{"", "session"} {
		for _, path := range []string{"offers", "connect?to=" + o.ID} {
			if s, _, _ := do("GET", "/svc/forward/"+path, "home", peer); s != 403 {
				t.Error(peer, path, s)
			}
		}
	}
	s, body, _ := do("GET", "/svc/forward/offers", "home", laptop)
	if s != 200 || strings.Contains(body, "target") || strings.Contains(body, "127.0.0.1") || !strings.Contains(body, o.ID) {
		t.Error(s, body)
	}
	for _, to := range []string{"", "127.0.0.1:22", "22"} {
		if s, _, _ := do("GET", "/svc/forward/connect?to="+to, "home", laptop); s != 404 {
			t.Error(to, s)
		}
	}
	if s, _, _ := do("POST", "/svc/forward/offer", "home", laptop); s != 404 {
		t.Error("another device reached the settings", s)
	}
	_, _, resp := do("GET", "/svc/forward/connect?to="+o.ID, "home", laptop)
	defer resp.Body.Close()
	id, err := readFrame(resp.Body, make([]byte, frameMax))
	if err != nil {
		t.Fatal(err)
	}
	other := strings.Repeat("c", 32)
	if s, _, _ := do("POST", "/svc/forward/up?n=0&c="+string(id), "home", other); s != 404 {
		t.Error("another device wrote into the connection", s)
	}
	if s, _, _ := do("POST", "/svc/forward/up?n=0&c="+string(id), "home", laptop); s != 204 {
		t.Error(s)
	}
	if s, _, _ := do("POST", "/svc/forward/up?n=0&c="+string(id), "home", laptop); s != 409 {
		t.Error("the same piece twice", s)
	}
}

func TestStore(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	for in, want := range map[string]string{"8080": "127.0.0.1:8080", " 192.168.1.1:80 ": "192.168.1.1:80", ":22": "127.0.0.1:22", "nas.lan:5000": "nas.lan:5000", "[::1]:3000": "[::1]:3000"} {
		if o, err := s.AddOffer(Offer{Kind: "tcp", Target: in}); err != nil || o.Target != want {
			t.Error(in, o, err)
		}
	}
	for _, bad := range []Offer{{Kind: "tcp", Target: "8080"}, {Kind: "tcp"}, {Kind: "tcp", Target: "0"}, {Kind: "tcp", Target: "70000"}, {Kind: "tcp", Target: "a b:1"}, {Kind: "udp", Target: "1"}, {Kind: "tcp", Target: "http://x:1"}, {Kind: "tcp", Target: "1", Name: strings.Repeat("长", 41)}} {
		if _, err := s.AddOffer(bad); err == nil {
			t.Errorf("%+v", bad)
		}
	}
	var out bytes.Buffer
	for _, args := range [][]string{{"open", "--http", "3000", "开发  网站"}, {"list"}} {
		if err := command(s, args, &out); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.Contains(out.String(), "\thttp\t127.0.0.1:3000\t开发 网站\n") {
		t.Error(out.String())
	}
	list, _ := s.Offers()
	if err := command(s, []string{"close", list[0].ID}, &out); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"close", list[0].ID}, {"open"}, {"open", "--http"}, {"open", "1", "2", "3"}, {"x"}} {
		if command(s, args, io.Discard) == nil {
			t.Error(args)
		}
	}
	os.WriteFile(filepath.Join(dir, "offers.json"), []byte("{"), 0600)
	if _, err := s.AddOffer(Offer{Kind: "tcp", Target: "9"}); err == nil {
		t.Error("overwrote a damaged file")
	}
}

func TestLocal(t *testing.T) {
	p := newPair(t, "direct")
	opened := ""
	old := open
	defer func() { open = old }()
	open = func(a string) error { opened = a; return nil }
	call := func(s *Service, name string, v any) (int, string) {
		b, _ := json.Marshal(v)
		r := httptest.NewRequest("POST", "/local/"+name, bytes.NewReader(b))
		r.Header.Set("X-AnyPath-Token", s.token)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	if c, b := call(p.home, "offer", Offer{Kind: "http", Target: "8080", Name: "后台"}); c != 200 {
		t.Fatal(b)
	}
	id := first(p)
	use := map[string]any{"use": Use{Device: home, Offer: id, Kind: "http", Port: 0}}
	if c, b := call(p.laptop, "theirs", use); c != 200 || !strings.Contains(b, `"route":"direct"`) || !strings.Contains(b, `"port":8080`) || !strings.Contains(b, "后台") {
		t.Fatal(c, b)
	}
	if c, _ := call(p.laptop, "browse", use); c != 400 || opened != "" {
		t.Error("opened a page of nothing", opened)
	}
	if c, b := call(p.laptop, "use", use); c != 200 {
		t.Fatal(b)
	}
	s, _ := p.laptop.client.States()
	if c, _ := call(p.laptop, "browse", use); c != 200 || opened != fmt.Sprintf("http://127.0.0.1:%d/", s[0].Port) {
		t.Error(c, opened)
	}
	// Nothing answers at the target.
	isCut(dialT(t, fmt.Sprintf("127.0.0.1:%d", s[0].Port)))
	if _, b := call(p.laptop, "state", nil); !strings.Contains(b, "对方设备上的服务没有响应") {
		t.Error(b)
	}
	for _, bad := range []Use{{Device: "x", Offer: id}, {Device: home}, {Device: home, Offer: "../x"}, {Device: home, Offer: id, Port: -1}} {
		if c, _ := call(p.laptop, "use", map[string]any{"use": bad}); c != 400 {
			t.Errorf("%+v", bad)
		}
	}
	if c, _ := call(p.home, "withdraw", Offer{ID: id}); c != 200 {
		t.Error(c)
	}
	if c, b := call(p.home, "theirs", use); c != 400 {
		t.Error(b)
	}
}
