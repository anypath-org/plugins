package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/html"
)

const (
	maxFeed = 12 << 20
	agent   = "Mozilla/5.0 (compatible; AnyPath RSS; +https://anypath.org)"
)

var errPrivate = errors.New("其他设备不能让这台电脑访问局域网地址，请先在这台电脑上订阅")

// Replaced in tests.
var (
	proxyFor  = http.ProxyFromEnvironment
	resolveIP = func(ctx context.Context, host string) ([]netip.Addr, error) {
		return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	}
	isPublic = public
	// transport, when set, answers instead of the network.
	transport func(*http.Request) (*http.Response, error)
)

type replaced func(*http.Request) (*http.Response, error)

func (f replaced) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

var special = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("2002::/16"),
}

// public tells addresses of the internet from this computer and its
// network. 198.18.0.0/15 counts as public: proxy software answers with it
// for every name.
func public(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, p := range special {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

type outsideOnly struct{}

// checkURL refuses addresses of the local network when another device asks.
func checkURL(ctx context.Context, u *url.URL) error {
	if (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return errors.New("网址无效")
	}
	if ctx.Value(outsideOnly{}) == nil {
		return nil
	}
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		if !isPublic(ip) {
			return errPrivate
		}
		return nil
	}
	ips, err := resolveIP(ctx, host)
	if err != nil {
		return err
	}
	for _, ip := range ips {
		if !isPublic(ip) {
			return errPrivate
		}
	}
	return nil
}

// Connections made for other devices are checked once more at the address
// they go to: a name may change its answer in between.
func dial(ctx context.Context, network, address string) (net.Conn, error) {
	d := &net.Dialer{Timeout: 10 * time.Second}
	return d.DialContext(ctx, network, address)
}

func guarded(ctx context.Context, network, address string) (net.Conn, error) {
	d := &net.Dialer{Timeout: 10 * time.Second, Control: func(_, at string, _ syscall.RawConn) error {
		if a, err := netip.ParseAddrPort(at); err != nil || !isPublic(a.Addr()) {
			return errPrivate
		}
		return nil
	}}
	return d.DialContext(ctx, network, address)
}

func newClient(outside bool) *http.Client {
	tr := &http.Transport{Proxy: proxyFor, DialContext: dial, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 20 * time.Second, MaxIdleConnsPerHost: 2, IdleConnTimeout: 30 * time.Second, ForceAttemptHTTP2: true}
	c := &http.Client{Timeout: 40 * time.Second, Transport: tr, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) > 6 {
			return errors.New("跳转太多")
		}
		return checkURL(r.Context(), r.URL)
	}}
	if transport != nil {
		c.Transport = replaced(transport)
	}
	if outside {
		// Through a proxy the connection goes to the proxy; the name was
		// checked before.
		tr.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
			if u, _ := proxyFor(&http.Request{URL: &url.URL{Scheme: "https", Host: "www.example.com"}}); u != nil && sameHost(u, address) {
				return dial(ctx, network, address)
			}
			return guarded(ctx, network, address)
		}
	}
	return c
}

func sameHost(proxy *url.URL, address string) bool {
	port := proxy.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443", "socks5": "1080"}[proxy.Scheme]
	}
	return net.JoinHostPort(proxy.Hostname(), port) == address
}

type page struct {
	body           []byte
	kind           string
	address        string // after redirects
	etag, modified string
	unchanged      bool
}

type fetcher struct{ inside, outside *http.Client }

func (f *fetcher) get(ctx context.Context, address, etag, modified string, lan bool) (*page, error) {
	c := f.inside
	if !lan {
		c = f.outside
		ctx = context.WithValue(ctx, outsideOnly{}, true)
	}
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, errors.New("网址无效")
	}
	if err := checkURL(ctx, req.URL); err != nil {
		return nil, explain(err)
	}
	req.Header.Set("User-Agent", agent)
	req.Header.Set("Accept", "application/atom+xml, application/rss+xml, application/feed+json, application/xml;q=0.9, text/html;q=0.8, */*;q=0.5")
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	if modified != "" {
		req.Header.Set("If-Modified-Since", modified)
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, explain(err)
	}
	defer resp.Body.Close()
	p := &page{kind: resp.Header.Get("Content-Type"), address: resp.Request.URL.String(), etag: resp.Header.Get("ETag"), modified: resp.Header.Get("Last-Modified")}
	if resp.StatusCode == 304 {
		p.unchanged = true
		return p, nil
	}
	if resp.StatusCode != 200 {
		return nil, errors.New(map[int]string{401: "需要登录", 403: "网站拒绝访问", 404: "地址不存在", 410: "已经停用", 429: "访问太频繁，稍后再试"}[resp.StatusCode] + "（" + strconv.Itoa(resp.StatusCode) + "）")
	}
	p.body, err = io.ReadAll(io.LimitReader(resp.Body, maxFeed+1))
	if err != nil {
		return nil, explain(err)
	}
	if len(p.body) > maxFeed {
		return nil, errors.New("内容太大")
	}
	return p, nil
}

func explain(err error) error {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var late net.Error
	switch {
	case errors.Is(err, errPrivate):
		return errPrivate
	case errors.As(err, &dns):
		return errors.New("找不到这个网站")
	case errors.As(err, &cert):
		return errors.New("网站的证书无效")
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &late) && late.Timeout():
		return errors.New("连接超时")
	case strings.Contains(err.Error(), "proxyconnect"):
		return errors.New("代理连不上")
	case strings.Contains(err.Error(), "跳转太多"), strings.Contains(err.Error(), "网址无效"):
		return errors.New("跳转有误")
	}
	return errors.New("连不上网站")
}

type Found struct {
	URL   string `json:"url"`
	Title string `json:"title"`
}

func webAddress(text string) (string, error) {
	text = strings.TrimSpace(text)
	if rest, ok := strings.CutPrefix(text, "feed://"); ok {
		text = "https://" + rest
	}
	text = strings.TrimPrefix(text, "feed:")
	if text != "" && !strings.Contains(text, "://") {
		text = "https://" + text
	}
	u, err := url.Parse(text)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || strings.ContainsAny(u.Host, " \t") || len(text) > 1000 {
		return "", errors.New("网址无效")
	}
	u.Fragment = ""
	return u.String(), nil
}

// Find returns the feeds at an address: the feed itself, those a page
// declares, or those at the usual places.
func (f *fetcher) Find(ctx context.Context, text string, lan bool) ([]Found, error) {
	address, err := webAddress(text)
	if err != nil {
		return nil, err
	}
	p, err := f.get(ctx, address, "", "", lan)
	if err != nil {
		return nil, err
	}
	name := func(feed *Feed, at string) string {
		if feed.Title != "" {
			return feed.Title
		}
		u, _ := url.Parse(at)
		return u.Host
	}
	if feed, err := Parse(p.body, p.kind, p.address); err == nil {
		return []Found{{address, name(feed, address)}}, nil
	}
	found := declared(p)
	try := []string{}
	for _, x := range found {
		try = append(try, x.URL)
	}
	if len(try) == 0 {
		base, _ := url.Parse(p.address)
		for _, at := range []string{"/feed", "/rss.xml", "/atom.xml", "/feed.xml", "/index.xml", "/rss"} {
			try = append(try, resolve(base, at))
		}
	}
	// Only offer what really is a feed.
	type result struct {
		at   int
		feed *Feed
	}
	results := make(chan result, len(try))
	for i, at := range try {
		go func() {
			var feed *Feed
			if p, err := f.get(ctx, at, "", "", lan); err == nil {
				feed, _ = Parse(p.body, p.kind, p.address)
			}
			results <- result{i, feed}
		}()
	}
	good := make([]*Feed, len(try))
	for range try {
		r := <-results
		good[r.at] = r.feed
	}
	out := []Found{}
	same := map[string]bool{}
	for i, feed := range good {
		if feed == nil {
			continue
		}
		x := Found{try[i], name(feed, try[i])}
		if len(found) == 0 {
			// The usual places often lead to the same feed.
			key := feed.Title
			if len(feed.Items) > 0 {
				key += feed.Items[0].ID
			}
			if same[key] {
				continue
			}
			same[key] = true
		} else if found[i].Title != "" && len(found) > 1 {
			x.Title = found[i].Title
		}
		out = append(out, x)
	}
	if len(out) == 0 {
		return nil, errors.New("这个网站没有提供订阅源")
	}
	return out, nil
}

// declared lists the feeds in the <link> elements of a page.
func declared(p *page) []Found {
	base, _ := url.Parse(p.address)
	out := []Found{}
	z := html.NewTokenizer(bytes.NewReader(p.body))
	for len(out) < 10 {
		t := z.Next()
		if t == html.ErrorToken {
			break
		}
		if t != html.StartTagToken && t != html.SelfClosingTagToken {
			continue
		}
		tag := z.Token()
		if tag.Data != "link" {
			continue
		}
		a := map[string]string{}
		for _, x := range tag.Attr {
			a[strings.ToLower(x.Key)] = x.Val
		}
		kind := strings.ToLower(a["type"])
		if !strings.Contains(strings.ToLower(a["rel"]), "alternate") || !(strings.Contains(kind, "rss") || strings.Contains(kind, "atom") || strings.Contains(kind, "feed+json")) {
			continue
		}
		at := resolve(base, a["href"])
		dup := at == ""
		for _, o := range out {
			dup = dup || o.URL == at
		}
		if !dup {
			out = append(out, Found{at, cut(a["title"], 100)})
		}
	}
	return out
}
