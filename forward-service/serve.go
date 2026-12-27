package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"time"
)

// The side that owns the port: other devices connect to offers by id and
// can name neither host nor port.

const (
	maxLinks = 400 // of all devices together
	upWait   = 30 * time.Second
)

// Changed in tests.
var (
	heartbeat  = 20 * time.Second
	offerCheck = time.Second
)

// link is one connection to a target, made for one device.
type link struct {
	peer, offer string
	conn        *net.TCPConn
	ctx         context.Context
	cancel      context.CancelFunc

	mu    sync.Mutex
	next  int           // number of the upload to be written next
	moved chan struct{} // closed when next changes
}

type server struct {
	store *Store
	mu    sync.Mutex
	links map[string]*link
}

var deviceID = regexp.MustCompile(`^[a-f0-9]{32}$`)

func (s *server) count(offer string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, l := range s.links {
		if l.offer == offer {
			n++
		}
	}
	return n
}

// watch ends the links of offers that were taken back, also by the
// command line.
func (s *server) watch() {
	for {
		time.Sleep(offerCheck)
		s.drop()
	}
}

func (s *server) drop() {
	s.mu.Lock()
	busy := len(s.links) > 0
	s.mu.Unlock()
	if !busy {
		return
	}
	list, _ := s.store.Offers()
	open := map[string]bool{}
	for _, o := range list {
		open[o.ID] = true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, l := range s.links {
		if !open[l.offer] {
			l.cancel()
		}
	}
}

// connect opens the target and streams what it says until it ends.
func (s *server) connect(w http.ResponseWriter, r *http.Request, peer string) {
	o, ok := s.store.Offer(r.URL.Query().Get("to"))
	if !ok {
		http.Error(w, "对方已不再开放这个端口", 404)
		return
	}
	s.mu.Lock()
	full := len(s.links) >= maxLinks
	s.mu.Unlock()
	if full {
		http.Error(w, "对方的连接太多", 503)
		return
	}
	d := net.Dialer{Timeout: 10 * time.Second}
	c, err := d.DialContext(r.Context(), "tcp", o.Target)
	if err != nil {
		http.Error(w, "对方设备上的服务没有响应", 502)
		return
	}
	defer c.Close()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	b := make([]byte, 16)
	rand.Read(b)
	id := hex.EncodeToString(b)
	l := &link{peer: peer, offer: o.ID, conn: c.(*net.TCPConn), ctx: ctx, cancel: cancel, moved: make(chan struct{})}
	s.mu.Lock()
	s.links[id] = l
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.links, id)
		s.mu.Unlock()
	}()
	// Taken back while connecting.
	if _, ok := s.store.Offer(o.ID); !ok {
		http.Error(w, "对方已不再开放这个端口", 404)
		return
	}
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	f := &frameWriter{w: w, ctrl: http.NewResponseController(w)}
	if f.data([]byte(id)) != nil {
		return
	}
	// Nothing may write once this request is over.
	var beat sync.WaitGroup
	defer func() { cancel(); beat.Wait() }()
	beat.Go(func() {
		t := time.NewTicker(heartbeat)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if f.send(0, nil) != nil {
					cancel()
					return
				}
			}
		}
	})
	buf := make([]byte, frameMax)
	for {
		n, err := c.Read(buf)
		if n > 0 && f.data(buf[:n]) != nil {
			return
		}
		if errors.Is(err, io.EOF) && ctx.Err() == nil {
			f.send(frameEnd, nil)
			// The other direction may go on; the caller ends the request.
			<-ctx.Done()
			return
		}
		if err != nil {
			return // no end frame: the other side sees a cut
		}
	}
}

// up writes one numbered piece to the target, after the ones before it. A
// piece may be a few bytes or a request that stays open for long.
func (s *server) up(w http.ResponseWriter, r *http.Request, peer string) {
	q := r.URL.Query()
	n, err := strconv.Atoi(q.Get("n"))
	s.mu.Lock()
	l := s.links[q.Get("c")]
	s.mu.Unlock()
	if l == nil || l.peer != peer || err != nil || n < 0 {
		http.Error(w, "连接已结束", 404)
		return
	}
	late := time.NewTimer(upWait)
	defer late.Stop()
	for {
		l.mu.Lock()
		next, moved := l.next, l.moved
		l.mu.Unlock()
		if next == n {
			break
		}
		if n < next {
			http.Error(w, "重复的数据", 409)
			return
		}
		select {
		case <-moved:
		case <-r.Context().Done():
			return
		case <-late.C:
			l.cancel()
			http.Error(w, "数据不完整", 409)
			return
		}
	}
	// Do not wait for more to send once the link is gone.
	rc := http.NewResponseController(w)
	cut := make(chan struct{})
	stop := context.AfterFunc(l.ctx, func() { rc.SetReadDeadline(time.Now()); close(cut) })
	defer func() {
		if !stop() {
			<-cut
		}
	}()
	_, err = io.Copy(l.conn, r.Body)
	if err == nil && q.Get("end") == "1" {
		l.conn.CloseWrite() // fails when the target closed first; nothing is lost
	}
	if err != nil {
		// Part of the piece may be written; nothing can follow it.
		l.cancel()
		http.Error(w, "连接已结束", 410)
		return
	}
	l.mu.Lock()
	l.next++
	close(l.moved)
	l.moved = make(chan struct{})
	l.mu.Unlock()
	w.WriteHeader(204)
}
