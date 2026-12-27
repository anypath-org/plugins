package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/html/charset"
	"golang.org/x/text/transform"
)

const rss = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel><title>Tom &amp;amp; Co</title><atom:link href="https://a.example/feed" rel="self"/><link>/</link>
<item><title><![CDATA[一 & <b>二</b>]]></title><link>/p/1</link><guid isPermaLink="false">g1</guid><pubDate>Tue, 14 Nov 2023 22:13:20 GMT</pubDate><dc:creator>小明</dc:creator>
<description>short</description><content:encoded><![CDATA[<p>全文&nbsp;<img src="x.png"></p><script>bad()</script>]]></content:encoded></item>
<item><title>no date</title><guid>https://a.example/p/2</guid><description>a &lt;i&gt;b&lt;/i&gt;</description></item>
<item><title>again</title><guid>g1</guid></item><item></item>
</channel></rss>`

func TestRSS(t *testing.T) {
	f, err := Parse([]byte(rss), "", "https://a.example/feed")
	if err != nil {
		t.Fatal(err)
	}
	if f.Title != "Tom & Co" || f.Site != "https://a.example/" || len(f.Items) != 2 {
		t.Fatalf("%+v", f)
	}
	a, b := f.Items[0], f.Items[1]
	if a.Title != "一 & 二" || a.Link != "https://a.example/p/1" || a.Time != 1700000000000 || a.Author != "小明" || !strings.Contains(a.HTML, "全文") || a.Summary != "全文" || a.Undated {
		t.Errorf("%+v", a)
	}
	if b.Link != "https://a.example/p/2" || !b.Undated || b.HTML != "a <i>b</i>" || b.Summary != "a b" || len(b.ID) != 7 || a.ID == b.ID {
		t.Errorf("%+v", b)
	}
}

func TestOtherFormats(t *testing.T) {
	atom := `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/"><title type="html">A &amp;lt;b&amp;gt;</title><link rel="self" href="/self"/><link href="https://b.example"/>
<entry><id>1</id><title>x &lt; y</title><link rel="alternate" href="/1"/><updated>2023-11-14T22:13:20Z</updated><author><name>N</name></author><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">a <b title="&quot;q">c</b><br/>d &amp; e</div></content></entry>
<entry><id>2</id><title>v</title><link href="/2"/><published>2023-11-15T06:13:20+08:00</published><media:group><media:thumbnail url="https://i.example/t.jpg"/><media:description>l1
l2 &lt;x&gt;</media:description></media:group></entry></feed>`
	f, err := Parse([]byte(atom), "", "https://b.example/feed")
	if err != nil || f.Title != "A <b>" || f.Site != "https://b.example" || len(f.Items) != 2 {
		t.Fatalf("%+v %v", f, err)
	}
	if i := f.Items[0]; i.Title != "x < y" || i.Link != "https://b.example/1" || i.Time != 1700000000000 || i.Author != "N" || !strings.Contains(i.HTML, `<b title="&#34;q">c</b><br>d &amp; e`) {
		t.Errorf("%+v", i)
	}
	if i := f.Items[1]; i.Time != 1700000000000 || !strings.Contains(i.HTML, `<img src="https://i.example/t.jpg">`) || !strings.Contains(i.HTML, "l1<br>l2 &lt;x&gt;") {
		t.Errorf("%+v", i)
	}
	rdf := `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>R</title><link>https://c.example</link></channel><item><title>i</title><link>https://c.example/1</link><dc:date>2023-11-14T22:13:20Z</dc:date></item></rdf:RDF>`
	if f, err = Parse([]byte(rdf), "", "https://c.example/rdf"); err != nil || f.Title != "R" || len(f.Items) != 1 || f.Items[0].Time != 1700000000000 {
		t.Fatalf("%+v %v", f, err)
	}
	js := `{"version":"https://jsonfeed.org/version/1.1","title":"J","home_page_url":"https://d.example","items":[{"id":5,"url":"/x","content_text":"a<b\nc","date_published":"2023-11-14T22:13:20Z","authors":[{"name":"M"}]}]}`
	if f, err = Parse([]byte(js), "", "https://d.example/feed.json"); err != nil || len(f.Items) != 1 || f.Items[0].HTML != "<p>a&lt;b<br>c</p>" || f.Items[0].Title != "a<b c" || f.Items[0].Author != "M" {
		t.Fatalf("%+v %v", f, err)
	}
	for _, bad := range []string{"", "hello", "<!DOCTYPE html><html><body>x</body></html>", "<html>", "{}", `{"a":1}`, "<a><b></b></a>", "<rss></rss>", "<", strings.Repeat("<a>", 5000)} {
		if _, err := Parse([]byte(bad), "", "https://x.example"); err == nil {
			t.Errorf("%.20q accepted", bad)
		}
	}
}

func TestEncodings(t *testing.T) {
	text := `<rss><channel><title>中文标题</title><item><title>第一篇</title><guid>1</guid></item></channel></rss>`
	gbk := func(s string) []byte {
		e, _ := charset.Lookup("gbk")
		b, _, _ := transform.Bytes(e.NewEncoder(), []byte(s))
		return b
	}
	utf16 := func(s string) []byte {
		b := []byte{0xff, 0xfe}
		for _, r := range s {
			b = append(b, byte(r), byte(r>>8))
		}
		return b
	}
	for name, c := range map[string]struct {
		body []byte
		kind string
	}{
		"utf-8":            {[]byte("\ufeff" + text), ""},
		"declared":         {gbk(`<?xml version="1.0" encoding="gb2312"?>` + text), "text/xml"},
		"header":           {gbk(text), "text/xml; charset=GBK"},
		"utf-16":           {utf16(`<?xml version="1.0" encoding="utf-16"?>` + text), ""},
		"control":          {[]byte(strings.Replace(text, "第一篇", "第\x0b一\x01篇", 1)), ""},
		"cut off":          {[]byte(text[:len(text)-20]), ""},
		"entity, unclosed": {[]byte(strings.Replace(text, "第一篇", "第一篇&nbsp;<br>", 1)), ""},
	} {
		f, err := Parse(c.body, c.kind, "https://a.example")
		if err != nil || f.Title != "中文标题" || len(f.Items) != 1 || strings.TrimSpace(f.Items[0].Title) != "第一篇" {
			t.Errorf("%s: %+v %v", name, f, err)
		}
	}
}

func TestTimes(t *testing.T) {
	for _, s := range []string{"Tue, 14 Nov 2023 22:13:20 GMT", "Tue, 14 Nov 2023 22:13:20 +0000", "14 Nov 2023 14:13:20 PST", "Tue, 14 Nov 2023 17:13:20 EST", "Wed, 15 Nov 2023 06:13:20 +0800", "2023-11-14T22:13:20Z", "2023-11-14T22:13:20.000Z", "2023-11-15T06:13:20+08:00", "2023-11-15T06:13:20+0800", "2023-11-14 22:13:20", " Tue,  14 Nov 2023\n22:13:20 GMT ", "Tue Nov 14 22:13:20 2023", "周二, 14 Nov 2023 22:13:20 GMT"} {
		if got := parseTime(s); got != 1700000000000 {
			t.Errorf("%q: %d", s, got)
		}
	}
	for _, s := range []string{"", "soon", "0001-01-01T00:00:00Z", "Thu, 01 Jan 1970 00:00:00 GMT"} {
		if got := parseTime(s); got != 0 {
			t.Errorf("%q: %d", s, got)
		}
	}
}

func TestMerge(t *testing.T) {
	at := int64(10_000)
	a, _ := merge(nil, []Item{{ID: "a", Undated: true}, {ID: "b", Time: 5000}, {ID: "c", Time: 99_000}}, at)
	if a[0].Time != at || a[1].Time != at || a[2].ID != "b" {
		t.Fatalf("%+v", a)
	}
	b, changed := merge(a, []Item{{ID: "a", Undated: true}, {ID: "b", Time: 5000}, {ID: "c", Time: 99_000}}, 20_000)
	if changed || fmt.Sprint(a) != fmt.Sprint(b) {
		// An item dated in the future keeps the time it was first seen.
		t.Fatalf("%v %+v", changed, b)
	}
	b, changed = merge(a, []Item{{ID: "d", Time: 15_000}}, 20_000)
	if !changed || len(b) != 4 || b[0].ID != "d" {
		t.Fatalf("%+v", b)
	}
	many := []Item{}
	for i := range 80 {
		many = append(many, Item{ID: fmt.Sprint("n", i), Time: int64(30_000 + i)})
	}
	more := []Item{}
	for i := range 80 {
		more = append(more, Item{ID: fmt.Sprint("m", i), Time: int64(20_000 + i)})
	}
	if b, _ = merge(more, many, 90_000); len(b) != maxItems || b[0].ID != "n79" || b[99].ID != "m60" {
		t.Fatal(len(b), b[0], b[99])
	}
}

// web is a test site. Feeds at /feed; / is a page.
func web(t *testing.T) (*httptest.Server, *atomic.Int64) {
	var hits atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/feed", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("ETag", `"1"`)
		if r.Header.Get("If-None-Match") == `"1"` {
			w.WriteHeader(304)
			return
		}
		io.WriteString(w, rss)
	})
	mux.HandleFunc("/{$}", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `<!doctype html><head><link rel="stylesheet" href="x"><link rel="alternate" type="application/rss+xml" title="文章" href="/feed"><LINK REL='alternate' TYPE='application/atom+xml' title='坏的' href='/none'><link rel="alternate" hreflang="en" href="/en"></head>`)
	})
	mux.HandleFunc("/away", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://router.lan/feed", 302)
	})
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s, &hits
}

func call(t *testing.T, s *Service, path string, v any) (int, map[string]any) {
	b, _ := json.Marshal(v)
	r := httptest.NewRequest("POST", path, strings.NewReader(string(b)))
	r.Header.Set("X-AnyPath-Token", "key")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	var out any
	json.Unmarshal(w.Body.Bytes(), &out)
	if l, ok := out.([]any); ok {
		return w.Code, map[string]any{"list": l}
	}
	m, _ := out.(map[string]any)
	return w.Code, m
}

func feedOf(t *testing.T, s *Service, path, address string, have int64, force bool) map[string]any {
	for range 200 {
		_, r := call(t, s, path, request{URLs: []string{address}, Have: map[string]int64{address: have}, Force: force})
		f := r["feeds"].([]any)[0].(map[string]any)
		if f["pending"] == nil {
			return f
		}
		force = false
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("never fetched")
	return nil
}

func TestService(t *testing.T) {
	site, hits := web(t)
	dir := t.TempDir()
	s := NewService(dir, "key")
	at := site.URL + "/feed"
	f := feedOf(t, s, "/local/feeds", at, 0, false)
	if f["error"] != nil || f["title"] != "Tom & Co" || len(f["items"].([]any)) != 2 {
		t.Fatalf("%+v", f)
	}
	item := f["items"].([]any)[1].(map[string]any)
	if item["html"] != nil {
		t.Fatal("the list carries content")
	}
	if code, r := call(t, s, "/local/item", request{URL: at, ID: item["id"].(string)}); code != 200 || !strings.Contains(r["html"].(string), "全文") || r["base"] != site.URL+"/p/1" {
		t.Fatalf("%d %+v", code, r)
	}
	rev := int64(f["rev"].(float64))
	if f = feedOf(t, s, "/local/feeds", at, rev, false); f["items"] != nil || hits.Load() != 1 {
		t.Fatalf("%+v %d", f, hits.Load())
	}
	// Unchanged, then unreachable: the items stay.
	s.cache.mu.Lock()
	s.cache.feeds[at].Tried = 0
	s.cache.mu.Unlock()
	if f = feedOf(t, s, "/local/feeds", at, rev, false); f["error"] != nil || int64(f["rev"].(float64)) != rev || hits.Load() != 2 {
		t.Fatalf("%+v", f)
	}
	site.Close()
	s = NewService(dir, "key")
	s.cache.feeds[at].Tried = 0
	if f = feedOf(t, s, "/local/feeds", at, 0, false); f["error"] != "连不上网站" || len(f["items"].([]any)) != 2 {
		t.Fatalf("%+v", f)
	}
	// Nobody wants it any more.
	s.cache.feeds[at].Asked = now() - (keepFile + time.Hour).Milliseconds()
	s.cache.sweep()
	if _, err := os.Stat(s.cache.file(at)); !errors.Is(err, os.ErrNotExist) || len(s.cache.feeds) != 0 {
		t.Fatal("kept", err)
	}
	r := httptest.NewRequest("POST", "/svc/rss/feeds", strings.NewReader("{}"))
	w := httptest.NewRecorder()
	if s.ServeHTTP(w, r); w.Code != 403 {
		t.Fatal(w.Code)
	}
}

// Other devices of the account must not reach into this network.
func TestOtherDevices(t *testing.T) {
	site, hits := web(t)
	at := site.URL + "/feed"
	s := NewService(t.TempDir(), "key")
	if f := feedOf(t, s, "/svc/rss/feeds", at, 0, false); f["error"] != errPrivate.Error() || hits.Load() != 0 {
		t.Fatalf("%+v %d", f, hits.Load())
	}
	for _, u := range []string{at, "http://localhost:1/", "http://[::1]/", "http://10.0.0.1/", "http://[::ffff:192.168.1.1]/", "http://169.254.169.254/", "http://100.100.100.200/", "http://0.0.0.0/"} {
		if code, r := call(t, s, "/svc/rss/find", request{URL: u}); code != 400 || r["error"] != errPrivate.Error() {
			t.Errorf("%s: %d %v", u, code, r)
		}
	}
	if code, _ := call(t, s, "/svc/rss/open", request{URL: "https://a.example"}); code != 400 {
		t.Error("another device opened a page here")
	}
	// Once the local view uses it, other devices see it too.
	if f := feedOf(t, s, "/local/feeds", at, 0, false); f["error"] != nil {
		t.Fatalf("%+v", f)
	}
	if f := feedOf(t, s, "/svc/rss/feeds", at, 0, false); f["error"] != nil || f["items"] == nil {
		t.Fatalf("%+v", f)
	}

	// A public name that leads inside: by a redirect, or by answering
	// differently when the connection is made.
	oldR, oldP := resolveIP, isPublic
	defer func() { resolveIP, isPublic = oldR, oldP }()
	inside := netip.MustParseAddr("192.168.1.1")
	resolveIP = func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "router.lan" {
			return []netip.Addr{inside}, nil
		}
		return []netip.Addr{netip.MustParseAddr("192.0.2.1")}, nil
	}
	isPublic = func(ip netip.Addr) bool { return ip != inside }
	if code, r := call(t, s, "/svc/rss/find", request{URL: site.URL + "/away"}); code != 400 || r["error"] != errPrivate.Error() {
		t.Errorf("%d %v", code, r)
	}
	isPublic = public
	named := strings.Replace(at, "127.0.0.1", "localhost", 1)
	n := hits.Load()
	if code, r := call(t, s, "/svc/rss/find", request{URL: named}); code != 400 || r["error"] != errPrivate.Error() || hits.Load() != n {
		t.Errorf("%d %v", code, r)
	}
}

func TestThroughProxy(t *testing.T) {
	var asked atomic.Value
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Store(r.URL.String())
		io.WriteString(w, rss)
	}))
	defer proxy.Close()
	oldP, oldR := proxyFor, resolveIP
	defer func() { proxyFor, resolveIP = oldP, oldR }()
	proxyFor = func(*http.Request) (*url.URL, error) { return url.Parse(proxy.URL) }
	resolveIP = func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("192.0.2.1")}, nil
	}
	s := NewService(t.TempDir(), "key")
	if code, r := call(t, s, "/svc/rss/find", request{URL: "http://news.example/feed"}); code != 200 || asked.Load() != "http://news.example/feed" {
		t.Fatal(code, r)
	}
}

func TestFind(t *testing.T) {
	site, _ := web(t)
	s := NewService(t.TempDir(), "key")
	host := strings.TrimPrefix(site.URL, "http://")
	code, r := call(t, s, "/local/find", request{URL: site.URL})
	if code != 200 || len(r["list"].([]any)) != 1 || r["list"].([]any)[0].(map[string]any)["title"] != "文章" {
		t.Fatalf("%d %+v", code, r)
	}
	if code, r = call(t, s, "/local/find", request{URL: "http://" + host + "/feed#x"}); code != 200 || r["list"].([]any)[0].(map[string]any)["title"] != "Tom & Co" {
		t.Fatalf("%d %+v", code, r)
	}
	for _, u := range []string{"", "ftp://a", "http://" + host + "/none", "javascript:alert(1)"} {
		if code, _ := call(t, s, "/local/find", request{URL: u}); code != 400 {
			t.Error(u)
		}
	}
	plainSite := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			io.WriteString(w, "<html>hi</html>")
		case "/feed", "/rss.xml":
			io.WriteString(w, rss)
		default:
			http.NotFound(w, r)
		}
	}))
	defer plainSite.Close()
	if code, r = call(t, s, "/local/find", request{URL: plainSite.URL}); code != 200 || len(r["list"].([]any)) != 1 {
		t.Fatalf("%d %+v", code, r)
	}
}

func TestOpen(t *testing.T) {
	old := open
	defer func() { open = old }()
	opened := ""
	open = func(a string) error { opened = a; return nil }
	s := NewService(t.TempDir(), "key")
	for u, ok := range map[string]bool{"https://a.example/x?y": true, "file:///etc/passwd": false, "calc.exe": false, "javascript:1": false} {
		opened = ""
		if code, _ := call(t, s, "/local/open", request{URL: u}); (code == 200) != ok || (opened == u) != ok {
			t.Error(u, code, opened)
		}
	}
}

func TestLargeReply(t *testing.T) {
	s := NewService(t.TempDir(), "key")
	urls := []string{}
	for f := range 100 {
		e := &entry{URL: fmt.Sprintf("https://%d.example", f), Tried: now(), Rev: 1, LAN: true}
		for i := range 100 {
			e.Items = append(e.Items, Item{ID: fmt.Sprintf("%07d", i), Title: strings.Repeat("标题", 60), Summary: strings.Repeat("字", 120)})
		}
		s.cache.feeds[e.URL] = e
		urls = append(urls, e.URL)
	}
	have := map[string]int64{}
	for round := 0; len(have) < 100; round++ {
		if round > 10 {
			t.Fatal("no end", len(have))
		}
		b, _ := json.Marshal(request{URLs: urls, Have: have})
		r := httptest.NewRequest("POST", "/local/feeds", strings.NewReader(string(b)))
		r.Header.Set("X-AnyPath-Token", "key")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Body.Len() > 4<<20 {
			t.Fatal(w.Body.Len())
		}
		var v struct{ Feeds []feedState }
		json.Unmarshal(w.Body.Bytes(), &v)
		for _, f := range v.Feeds {
			if f.Items != nil {
				have[f.URL] = f.Rev
			}
		}
	}
}

func TestDiscover(t *testing.T) {
	site, _ := web(t)
	s := NewService(t.TempDir(), "key")
	code, r := call(t, s, "/local/peek", request{URL: site.URL + "/feed"})
	if code != 200 || r["title"] != "Tom & Co" || len(r["items"].([]any)) != 2 || len(s.cache.feeds) != 0 {
		t.Fatalf("%d %+v", code, r)
	}
	if r["items"].([]any)[0].(map[string]any)["html"] != nil {
		t.Error("the look carries content")
	}
	// Another device cannot look into this network.
	if code, r = call(t, s, "/svc/rss/peek", request{URL: site.URL + "/feed"}); code != 400 {
		t.Errorf("%d %+v", code, r)
	}
	if code, _ = call(t, s, "/local/peek", request{URL: site.URL + "/"}); code != 400 {
		t.Error(code)
	}

	day := int64(24 * 60 * 60 * 1000)
	at := 1000 * day
	list := func(ages ...int64) (out []Item) {
		for _, a := range ages {
			out = append(out, Item{Time: at - a*day})
		}
		return
	}
	for want, items := range map[float64][]Item{7: list(0, 1, 2, 3, 4, 5, 6, 7)[1:], 0.7: list(1, 20), 0: list(500, 600), 0.07: list(100, 200)} {
		if got := perWeek(items, at); math.Abs(got-want) > want*0.05 {
			t.Error(want, got)
		}
	}

	old := transport
	defer func() { transport = old }()
	asked := ""
	status := 200
	transport = func(r *http.Request) (*http.Response, error) {
		asked = r.URL.Host + " " + r.URL.Query().Get("query")
		body := fmt.Sprintf(`{"results":[{"feedId":"feed/https://a.example/rss","title":"甲","subscribers":12,"velocity":3.5,"lastUpdated":%d},{"feedId":"feed/https://old.example/","title":"旧","lastUpdated":1000},{"feedId":"feed/javascript:x","title":"坏"}]}`, now())
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
	}
	s = NewService(t.TempDir(), "key")
	code, r = call(t, s, "/svc/rss/search", request{Words: " 猫 & 狗 "})
	if l := r["list"].([]any); code != 200 || len(l) != 1 || l[0].(map[string]any)["url"] != "https://a.example/rss" || asked != "cloud.feedly.com 猫 & 狗" {
		t.Errorf("%d %+v %q", code, r, asked)
	}
	status = 429
	for _, words := range []string{"x", " "} {
		if code, _ = call(t, s, "/local/search", request{Words: words}); code != 400 {
			t.Error(words, code)
		}
	}
}
