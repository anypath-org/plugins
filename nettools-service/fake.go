//go:build fake

package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// For the browser tests only (../nettools/local.test.mjs): no request
// leaves this computer. The direct route cannot reach google.
type fakeWeb struct{ proxy bool }

func (f fakeWeb) RoundTrip(r *http.Request) (*http.Response, error) {
	answer := func(status int, body io.Reader) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(body), Request: r}, nil
	}
	if strings.HasPrefix(r.URL.Host, "speed.") {
		if r.Method == "POST" {
			buf := make([]byte, 1<<20)
			for {
				time.Sleep(20 * time.Millisecond)
				if r.Context().Err() != nil {
					return nil, r.Context().Err()
				}
				if _, err := io.ReadFull(r.Body, buf); err != nil {
					return answer(200, strings.NewReader("ok"))
				}
			}
		}
		return answer(200, &slow{ctx: r.Context(), left: 100})
	}
	time.Sleep(map[bool]time.Duration{false: 20, true: 60}[f.proxy] * time.Millisecond)
	switch r.URL.Host {
	case "myip.ipip.net":
		return answer(200, strings.NewReader(`{"ret":"ok","data":{"ip":"203.0.113.5","location":["中国","上海","上海","","电信"]}}`))
	case "www.cloudflare.com":
		if r.URL.Path != "/cdn-cgi/trace" {
			break
		}
		if f.proxy {
			return answer(200, strings.NewReader("ip=198.51.100.7\nloc=JP\n"))
		}
		return answer(200, strings.NewReader("ip=203.0.113.5\nloc=CN\n"))
	case "www.google.com", "www.youtube.com", "claude.ai", "chatgpt.com":
		if !f.proxy {
			return nil, context.DeadlineExceeded
		}
	}
	return answer(200, bytes.NewReader(nil))
}

type slow struct {
	ctx  context.Context
	left int
}

func (s *slow) Read(b []byte) (int, error) {
	time.Sleep(10 * time.Millisecond)
	if s.left--; s.left < 0 {
		return 0, io.EOF
	}
	return len(b), s.ctx.Err()
}

func init() {
	proxyOf = func(*url.URL) (*url.URL, error) { return url.Parse("http://user:secret@127.0.0.1:7890") }
	client = func(proxy bool) *http.Client { return &http.Client{Transport: fakeWeb{proxy}} }
	speedTime = 1500 * time.Millisecond
	speedWarm = 200 * time.Millisecond
	var n atomic.Int64
	resolve = func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "nowhere.example" {
			return nil, notFound("")
		}
		return []netip.Addr{netip.MustParseAddr("192.0.2.10")}, nil
	}
	echo = func(ctx context.Context, ip netip.Addr, timeout time.Duration) (time.Duration, error) {
		if n.Add(1)%4 == 0 {
			return 0, context.DeadlineExceeded
		}
		return time.Duration(20+n.Load()%3*5) * time.Millisecond, nil
	}
	askSystem = func(ctx context.Context, name, kind string) ([]string, error) { return []string{"198.18.0.9"}, nil }
	askServer = func(ctx context.Context, server, name string, t dnsmessage.Type) ([]string, error) {
		switch server {
		case "8.8.8.8:53":
			return nil, context.DeadlineExceeded
		case "1.1.1.1:53":
			return []string{"192.0.2.2", "192.0.2.1"}, nil
		case "9.9.9.9:53":
			return nil, notFound("没有这个域名")
		}
		if t == dnsmessage.TypeTXT {
			return []string{fmt.Sprint("v=spf1 include:", name)}, nil
		}
		return []string{"192.0.2.1", "192.0.2.2"}, nil
	}
}
