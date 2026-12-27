package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The side that uses the port: every connection to 127.0.0.1:port becomes
// a /connect request for what comes back and /up requests for what goes.

const (
	pieceMax  = 48 << 20 // the channel takes 64 MiB per request
	postMax   = 256 << 10
	inFlight  = 4
	silentFor = 75 * time.Second // three heartbeats missing
)

type listener struct {
	use    Use
	ln     net.Listener
	ctx    context.Context
	cancel context.CancelFunc
	open   atomic.Int64
	moved  atomic.Int64

	mu    sync.Mutex
	route string // of the last connection
	err   string // why the last connection failed
}

func (l *listener) note(route, err string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if route != "" {
		l.route = route
	}
	l.err = err
}

type client struct {
	store       *Store
	base, token string
	http        *http.Client

	mu   sync.Mutex
	open map[string]*listener // device/offer
	bad  map[string]string    // why a saved one could not listen
}

func newClient(store *Store, base, token string) *client {
	return &client{store: store, base: base, token: token, open: map[string]*listener{}, bad: map[string]string{},
		// No timeout: connections last. A proxy must not get between.
		http: &http.Client{Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 16, IdleConnTimeout: time.Minute, DisableCompression: true}}}
}

func (u Use) key() string { return u.Device + "/" + u.Offer }

func (c *client) request(ctx context.Context, method, device, path string, body io.Reader) (*http.Response, error) {
	if c.base == "" {
		return nil, errors.New("这台设备还不能访问其他设备")
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+"/d/"+device+"/forward/"+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-AnyPath-Token", c.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	return c.http.Do(req)
}

// start listens for u, at its port or, when that is taken, another one.
func (c *client) start(u Use) (Use, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if l := c.open[u.key()]; l != nil {
		return l.use, nil
	}
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(u.Port)))
	if err != nil && u.Port != 0 {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		c.bad[u.key()] = "不能在本机监听端口"
		return u, errors.New("不能在本机监听端口：" + err.Error())
	}
	delete(c.bad, u.key())
	u.Port = ln.Addr().(*net.TCPAddr).Port
	ctx, cancel := context.WithCancel(context.Background())
	l := &listener{use: u, ln: ln, ctx: ctx, cancel: cancel}
	c.open[u.key()] = l
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				time.Sleep(100 * time.Millisecond)
				continue
			}
			go c.carry(l, conn.(*net.TCPConn))
		}
	}()
	return u, nil
}

// Use starts and remembers a port of another device.
func (c *client) Use(u Use) (Use, error) {
	if !deviceID.MatchString(u.Device) || u.Offer == "" || len(u.Offer) > 32 || strings.ContainsAny(u.Offer, "/?#&%") || u.Port < 0 || u.Port > 65535 {
		return u, errors.New("请求无效")
	}
	if u.Kind != "http" && u.Kind != "https" {
		u.Kind = "tcp"
	}
	list, err := c.store.Uses()
	if err != nil {
		return u, err
	}
	if len(list) >= 50 {
		return u, errors.New("最多同时使用 50 个端口")
	}
	if u, err = c.start(u); err != nil {
		return u, err
	}
	next := []Use{}
	for _, x := range list {
		if x.key() != u.key() {
			next = append(next, x)
		}
	}
	return u, c.store.SaveUses(append(next, u))
}

func (c *client) Stop(device, offer string) error {
	key := device + "/" + offer
	c.mu.Lock()
	if l := c.open[key]; l != nil {
		l.cancel()
		l.ln.Close()
		delete(c.open, key)
	}
	delete(c.bad, key)
	c.mu.Unlock()
	list, err := c.store.Uses()
	if err != nil {
		return err
	}
	next := []Use{}
	for _, x := range list {
		if x.key() != key {
			next = append(next, x)
		}
	}
	return c.store.SaveUses(next)
}

// Restore listens again after a start of the program.
func (c *client) Restore() {
	list, _ := c.store.Uses()
	changed := false
	for i, u := range list {
		if v, err := c.start(u); err == nil && v.Port != u.Port {
			list[i], changed = v, true
		}
	}
	if changed {
		c.store.SaveUses(list)
	}
}

type useState struct {
	Use
	Open  int64  `json:"open"`
	Moved int64  `json:"moved"`
	Route string `json:"route,omitempty"`
	Error string `json:"error,omitempty"`
}

func (c *client) States() ([]useState, error) {
	list, err := c.store.Uses()
	out := []useState{}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, u := range list {
		s := useState{Use: u, Error: c.bad[u.key()]}
		if l := c.open[u.key()]; l != nil {
			l.mu.Lock()
			s.Port, s.Open, s.Moved, s.Route, s.Error = l.use.Port, l.open.Load(), l.moved.Load(), l.route, l.err
			l.mu.Unlock()
		}
		out = append(out, s)
	}
	return out, err
}

// carry moves one connection. Any failure ends it with a reset, so the
// program using it does not take a cut answer for a whole one.
func (c *client) carry(l *listener, conn *net.TCPConn) {
	l.open.Add(1)
	defer l.open.Add(-1)
	ctx, cancel := context.WithCancel(l.ctx)
	defer cancel()
	defer conn.Close()
	reset := func() { conn.SetLinger(0) }
	stop := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Now()) })
	defer stop()

	resp, err := c.request(ctx, "GET", l.use.Device, "connect?to="+url.QueryEscape(l.use.Offer), nil)
	if err != nil {
		if l.ctx.Err() == nil {
			l.note("", err.Error())
		}
		reset()
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		l.note("", reason(resp.StatusCode, strings.TrimSpace(string(b))))
		reset()
		return
	}
	// The other side always speaks within a heartbeat.
	alive := time.AfterFunc(silentFor, cancel)
	defer alive.Stop()
	down := &watched{r: resp.Body, alive: alive}
	buf := make([]byte, frameMax)
	id, err := readFrame(down, buf)
	if err != nil || len(id) != 32 {
		l.note("", "对方没有正常回答")
		reset()
		return
	}
	link := string(id)
	route := resp.Header.Get("X-AnyPath-Route")
	l.note(route, "")

	sent := make(chan error, 1)
	go func() {
		// Behind the space's server a request may only arrive once it is
		// complete, so there each piece is a request of its own.
		send := c.sendStream
		if route == "server" || route == "" {
			send = c.sendPieces
		}
		err := send(ctx, l, link, conn)
		if err != nil {
			cancel()
		}
		sent <- err
	}()
	for {
		b, err := readFrame(down, buf)
		if err == io.EOF {
			break
		}
		if err == nil {
			_, err = conn.Write(b)
			l.moved.Add(int64(len(b)))
		}
		if err != nil {
			reset()
			cancel()
			<-sent
			return
		}
	}
	conn.CloseWrite()
	// What is still sent needs the link: notice when it ends.
	go func() {
		io.Copy(io.Discard, down)
		cancel()
	}()
	if <-sent != nil {
		reset()
	}
}

func reason(status int, text string) string {
	switch {
	case status == 429:
		return "本月经空间服务器转发的流量已用完"
	case strings.HasPrefix(text, "对方"):
		return text
	case status == 404:
		return "对方没有安装或启用端口转发"
	}
	return "连不上对方设备"
}

// watched postpones the alarm with everything that arrives.
type watched struct {
	r     io.Reader
	alive *time.Timer
}

func (w *watched) Read(b []byte) (int, error) {
	n, err := w.r.Read(b)
	if n > 0 {
		w.alive.Reset(silentFor)
	}
	return n, err
}

func (c *client) post(ctx context.Context, l *listener, link string, n int, body io.Reader, end bool) error {
	path := fmt.Sprintf("up?c=%s&n=%d", link, n)
	if end {
		path += "&end=1"
	}
	resp, err := c.request(ctx, "POST", l.use.Device, path, body)
	if err != nil {
		return err
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<10))
	resp.Body.Close()
	if resp.StatusCode != 204 {
		return errCut
	}
	return nil
}

// piece ends after pieceMax bytes, or with the connection. It waits for the
// first byte before the request starts, so idle connections hold none.
type piece struct {
	conn  *net.TCPConn
	first []byte
	left  int
	moved *atomic.Int64
	err   error
}

func (p *piece) Read(b []byte) (int, error) {
	if len(p.first) > 0 {
		n := copy(b, p.first)
		p.first = p.first[n:]
		return n, nil
	}
	if p.err != nil || p.left <= 0 {
		return 0, io.EOF
	}
	n, err := p.conn.Read(b[:min(len(b), p.left)])
	p.left -= n
	p.moved.Add(int64(n))
	if err != nil {
		p.err = err
		if n == 0 {
			return 0, io.EOF
		}
	}
	return n, nil
}

func (c *client) sendStream(ctx context.Context, l *listener, link string, conn *net.TCPConn) error {
	buf := make([]byte, 32<<10)
	for n := 0; ; n++ {
		k, err := conn.Read(buf)
		if k == 0 && err == io.EOF {
			return c.post(ctx, l, link, n, nil, true)
		}
		if k == 0 && err != nil {
			return err
		}
		l.moved.Add(int64(k))
		p := &piece{conn: conn, first: buf[:k], left: pieceMax, moved: &l.moved, err: err}
		if err := c.post(ctx, l, link, n, p, false); err != nil {
			return err
		}
		if p.err != nil && p.err != io.EOF {
			return p.err
		}
	}
}

func (c *client) sendPieces(ctx context.Context, l *listener, link string, conn *net.TCPConn) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	stop := context.AfterFunc(ctx, func() { conn.SetReadDeadline(time.Now()) })
	defer stop()
	slots := make(chan struct{}, inFlight)
	var wait sync.WaitGroup
	buf := make([]byte, postMax)
	for n := 0; ; n++ {
		slots <- struct{}{}
		k, err := conn.Read(buf)
		if k > 0 {
			l.moved.Add(int64(k))
			b := bytes.Clone(buf[:k])
			wait.Go(func() {
				if err := c.post(ctx, l, link, n, bytes.NewReader(b), false); err != nil {
					cancel(err)
				}
				<-slots
			})
			if err == nil {
				continue
			}
			n++
		}
		wait.Wait()
		if e := context.Cause(ctx); e != nil {
			return e
		}
		if err != io.EOF {
			return err
		}
		return c.post(ctx, l, link, n, nil, true)
	}
}
