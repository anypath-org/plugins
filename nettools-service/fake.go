//go:build fake

package main

import (
	"bytes"
	"cmp"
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
	"golang.org/x/text/encoding/simplifiedchinese"
)

// For the browser tests only (../nettools/local.test.mjs): no request
// leaves this computer. The direct route cannot reach google.
type fakeWeb struct{ proxy bool }

func (f fakeWeb) RoundTrip(r *http.Request) (*http.Response, error) {
	answer := func(status int, body io.Reader) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(body), Request: r}, nil
	}
	if strings.HasSuffix(r.URL.Path, "/small") || strings.HasPrefix(r.URL.String(), flare+"cdn-cgi/") {
		// The line is slower to answer while something moves.
		time.Sleep(time.Duration(12+busy.Load()*30) * time.Millisecond)
		res, err := answer(200, strings.NewReader("1"))
		if r.URL.Host == "speed.cloudflare.com" {
			res.Header.Set("CF-RAY", map[bool]string{false: "a-HKG", true: "a-NRT"}[f.proxy])
		}
		return res, err
	}
	if strings.HasPrefix(r.URL.Host, "speed.") || r.URL.Host == "mensura.cdn-apple.com" {
		if r.Method == "POST" {
			busy.Add(1)
			defer busy.Add(-1)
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
		busy.Add(1)
		return answer(200, &slow{ctx: r.Context(), left: 100})
	}
	time.Sleep(map[bool]time.Duration{false: 20, true: 60}[f.proxy] * time.Millisecond)
	switch r.URL.Host {
	case "ipwho.is":
		switch r.URL.Path {
		case "/8.8.8.8":
			return answer(200, strings.NewReader(`{"success":true,"country_code":"US","region":"加利福尼亚州","city":"山景城","connection":{"asn":15169,"org":"Google LLC","isp":"Google LLC","type":"hosting"}}`))
		case "/1.2.3.4":
			return answer(429, strings.NewReader("{}"))
		}
		return answer(200, strings.NewReader(`{"success":true,"country_code":"CN","region":"江苏省","city":"南京","connection":{"asn":4134,"org":"Chinanet","isp":"China Telecom","type":"isp"}}`))
	case "whois.pconline.com.cn":
		text := `{"pro":"江苏省","city":"南京市","addr":"江苏省南京市 电信"}`
		if ip := r.URL.Query().Get("ip"); ip == "8.8.8.8" || ip == "1.2.3.4" {
			text = `{"pro":"","city":"","addr":" 美国"}`
		}
		text, _ = simplifiedchinese.GBK.NewEncoder().String(text)
		return answer(200, strings.NewReader(text))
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

// busy counts the transfers going on.
var busy atomic.Int64

type slow struct {
	ctx  context.Context
	left int
	over bool
}

func (s *slow) Read(b []byte) (int, error) {
	time.Sleep(10 * time.Millisecond)
	s.left--
	if err := s.ctx.Err(); err != nil || s.left < 0 {
		if !s.over {
			s.over = true
			busy.Add(-1)
		}
		return 0, cmp.Or(err, io.EOF)
	}
	return len(b), nil
}

func init() {
	proxyOf = func(*url.URL) (*url.URL, error) { return url.Parse("http://user:secret@127.0.0.1:7890") }
	client = func(proxy bool) *http.Client { return &http.Client{Transport: fakeWeb{proxy}} }
	speedTime = 1500 * time.Millisecond
	speedWarm = 200 * time.Millisecond
	whereIs = func(context.Context, string) string { return "" }
	reverse = func(_ context.Context, ip string) string {
		return map[string]string{"8.8.8.8": "dns.google"}[ip]
	}
	var n atomic.Int64
	resolve = func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "nowhere.example" {
			return nil, notFound("")
		}
		if host == "site.example" {
			return []netip.Addr{netip.MustParseAddr("2001:4860:4860::8888"), netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("114.114.114.114")}, nil
		}
		return []netip.Addr{netip.MustParseAddr("192.0.2.10")}, nil
	}
	echo = func(ctx context.Context, ip netip.Addr, timeout time.Duration) (time.Duration, error) {
		if n.Add(1)%4 == 0 {
			return 0, context.DeadlineExceeded
		}
		return time.Duration(20+n.Load()%3*5) * time.Millisecond, nil
	}
	askSystem = func(ctx context.Context, name, kind string) ([]string, error) {
		switch kind {
		case "CNAME":
			return nil, notFound("没有这种记录")
		case "NS":
			return []string{"ns1.example.com", "ns2.example.com"}, nil
		}
		return []string{"198.18.0.9"}, nil
	}
	askServer = func(ctx context.Context, server, name string, t dnsmessage.Type) ([]string, error) {
		if t == dnsmessage.TypeCNAME {
			return nil, notFound("没有这种记录")
		}
		switch server {
		case "8.8.8.8:53":
			return nil, context.DeadlineExceeded
		case "1.1.1.1:53":
			if t == dnsmessage.TypeNS {
				break
			}
			return []string{"192.0.2.2", "192.0.2.1"}, nil
		case "9.9.9.9:53":
			return nil, notFound("没有这个域名")
		}
		if t == dnsmessage.TypeNS {
			return []string{"ns2.example.com", "ns1.example.com"}, nil
		}
		if t == dnsmessage.TypeTXT {
			return []string{fmt.Sprint("v=spf1 include:", name)}, nil
		}
		return []string{"192.0.2.1", "192.0.2.2"}, nil
	}
}
