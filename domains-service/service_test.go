package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"anypath.org/plugins/domains-service/fakenet"
)

func TestNames(t *testing.T) {
	for in, want := range map[string]string{
		"example.com":                          "example.com com",
		" HTTPS://www.Example.com.cn:8443/a?b": "example.com.cn com.cn",
		"a.b.example.co.uk.":                   "example.co.uk co.uk",
		"例子。中国":                                "xn--fsqu00a.xn--fiqs8s 中国",
		"例子.cn":                                "xn--fsqu00a.cn cn",
		"me.github.io":                         "github.io io",
		"user@example.org":                     "example.org org",
	} {
		n, err := parseName(in)
		if err != nil || n.ASCII+" "+n.Suffix != want {
			t.Errorf("%q: %+v %v", in, n, err)
		}
	}
	for _, in := range []string{"", "com", "com.cn", "a_b.com", "-a.com", "example.nosuchtld", "a b.com", strings.Repeat("a", 64) + ".com", "x\r\ny.com"} {
		if n, err := parseName(in); err == nil {
			t.Errorf("%q accepted: %+v", in, n)
		}
	}
	names := func(text string) string {
		l, err := expand(text, []string{"com", "cn"})
		if err != nil {
			return err.Error()
		}
		s := []string{}
		for _, n := range l {
			s = append(s, n.Domain)
		}
		return strings.Join(s, " ")
	}
	for in, want := range map[string]string{
		"anypath":               "anypath.com anypath.cn",
		"https://anypath.org/x": "anypath.org anypath.com anypath.cn",
		"anypath.cn":            "anypath.cn anypath.com",
		"a1.org，b2\nA1.org":     "a1.org b2.com b2.cn",
		"例子":                    "例子.com 例子.cn",
		" ":                     "请输入名字或域名",
	} {
		if got := names(in); got != want {
			t.Errorf("%q: %s", in, got)
		}
	}
	long := strings.Builder{}
	for i := range 101 {
		long.WriteString("n" + strings.Repeat("x", i%50) + string(rune('a'+i%26)) + string(rune('a'+i/26)) + " ")
	}
	if got := names(long.String()); !strings.Contains(got, "200") {
		t.Error(got)
	}
}

// The answers in testdata/whois came from the registries on 2026-12-27.
func TestWhoisAnswers(t *testing.T) {
	files, _ := filepath.Glob("testdata/whois/*.txt")
	if len(files) < 25 {
		t.Fatal(len(files), "samples")
	}
	for _, f := range files {
		b, _ := os.ReadFile(f)
		_, want, _ := strings.Cut(strings.TrimSuffix(filepath.Base(f), ".txt"), "-")
		if r := parseWhois(string(b)); r.Status != want {
			t.Errorf("%s: %+v", f, r)
		}
	}
	for f, want := range map[string]string{
		"cn-taken": "互联网域名系统北京市工程研究中心有限公司 2003-03-17 2029-03-17",
		"co-taken": "MarkMonitor, Inc. 2010-02-25 2027-02-24",
		"hk-taken": " 2004-04-06 2027-03-31",
		"so-taken": "Mark Monitor 2011-01-24 2028-01-24",
		"gg-taken": "MarkMonitor Inc.  ",
		"eu-taken": "Markmonitor Inc.  ",
		"tw-taken": " 2027-10-31",
		"jp-taken": " 2005-05-30 2027-05-31",
	} {
		b, _ := os.ReadFile("testdata/whois/" + f + ".txt")
		r := parseWhois(string(b))
		if got := r.Registrar + " " + r.Created + " " + r.Expires; !strings.HasPrefix(want, " ") && got != want || !strings.Contains(got, strings.TrimSpace(want)) {
			t.Errorf("%s: %q", f, got)
		}
	}
	// None of these says that the domain is free.
	for _, s := range []string{"", "\n\n", "% terms\n", "Internal error", "Error: quota exceeded, try again later", "Too many requests", "<html>404 Not Found</html>",
		"Domain Name: x.cn\nRegistrar: Not Found Ltd\nNo match for nameserver", "This name is not available", "Server is available for queries on weekdays"[7:]} {
		if r := parseWhois(s); r.Status == Free {
			t.Errorf("%q is free", s)
		}
	}
}

func fake(t *testing.T) (*fakenet.Net, *Service, string) {
	n := &fakenet.Net{}
	oldT, oldD, oldG, oldO := transport, dialWhois, whoisGap, open
	transport, dialWhois, whoisGap = func() http.RoundTripper { return n }, n.Dial, 5*time.Millisecond
	open = func(a string) error { n.Set(func() { n.Asked = append(n.Asked, "open "+a) }); return nil }
	t.Cleanup(func() { transport, dialWhois, whoisGap, open = oldT, oldD, oldG, oldO })
	dir := t.TempDir()
	return n, NewService(dir, "secret"), dir
}

func call(t *testing.T, s *Service, name string, in, out any) string {
	t.Helper()
	b, _ := json.Marshal(in)
	r := httptest.NewRequest("POST", "/local/"+name, bytes.NewReader(b))
	if name == "state" {
		r = httptest.NewRequest("GET", "/local/state", nil)
	}
	r.Header.Set("X-AnyPath-Token", "secret")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 200 {
		var e struct{ Error string }
		json.Unmarshal(w.Body.Bytes(), &e)
		if e.Error == "" {
			t.Fatal(name, w.Code, w.Body)
		}
		return e.Error
	}
	if out != nil {
		if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
			t.Fatal(err)
		}
	}
	return ""
}

type obj = map[string]any

func TestCheck(t *testing.T) {
	n, s, _ := fake(t)
	check := func(d string) (r Result) {
		t.Helper()
		if e := call(t, s, "check", obj{"text": d}, &r); e != "" {
			t.Fatal(d, e)
		}
		return
	}
	for d, want := range map[string]string{"abc.com": Free, "taken.com": Taken, "abc.cn": Free, "taken.com.cn": Taken, "reserved.cn": Reserved, "abc.co": Free, "taken.co": Taken, "broken.com": Unknown, "broken.cn": Unknown, "abc.com.kp": Unknown, "abc.gg": Free, "abc.kr": Free} {
		if r := check(d); r.Status != want || (want == Unknown) != (r.Error != "") {
			t.Errorf("%s: %+v", d, r)
		}
	}
	if r := check("taken.com"); r.Registrar != "Example Registrar, Inc." || r.Created != "2019-05-06" || r.Expires != "2027-05-06" || r.States[0] != "client transfer prohibited" {
		t.Errorf("%+v", r)
	}
	if r := check("taken.com.cn"); r.Registrar != "阿里云计算有限公司（万网）" || r.Expires != "2027-01-20" {
		t.Errorf("%+v", r)
	}
	// The registry cuts the connection twice.
	n.Set(func() { n.Cut = 2 })
	if r := check("again.cn"); r.Status != Free {
		t.Errorf("%+v", r)
	}
	n.Set(func() { n.Cut = 3 })
	if r := check("never.cn"); r.Status != Unknown {
		t.Errorf("%+v", r)
	}
	// It was not remembered, and may be asked again.
	if r := check("never.cn"); r.Status != Free {
		t.Errorf("%+v", r)
	}
	before := len(n.Log())
	check("never.cn")
	if len(n.Log()) != before {
		t.Error("asked twice within minutes")
	}
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() { check("p" + string(rune('a'+i)) + ".cn") })
	}
	wg.Wait()
	if n.Most() != 1 {
		t.Error(n.Most(), "connections to CNNIC at once")
	}
}

func TestPrices(t *testing.T) {
	n, s, _ := fake(t)
	var p Prices
	if e := call(t, s, "prices", obj{"suffix": "com"}, &p); e != "" || len(p.Quotes) != 4 {
		t.Fatal(e, p)
	}
	if q := p.Quotes[1]; *q.Register.CNY != 35 || q.Register.Text != "$5" || q.Register.Coupon != nil {
		t.Errorf("%+v", q)
	}
	if q := p.Quotes[2]; *q.Register.CNY != 30 || *q.Register.Coupon != 9.9 || q.Renew.Coupon != nil {
		t.Errorf("%+v", q)
	}
	if q := p.Quotes[3]; q.Register.CNY != nil {
		t.Errorf("%+v", q)
	}
	var c []Coupon
	if e := call(t, s, "coupons", obj{"suffix": "com", "registrar": "coupon", "order": "register"}, &c); e != "" || len(c) != 1 || !c[0].NewUser || c[0].Code != "NEW-1" {
		t.Error(e, c)
	}
	call(t, s, "prices", obj{"suffix": "com"}, nil)
	call(t, s, "check", obj{"text": "private-name.com"}, nil)
	asked := 0
	for _, a := range n.Log() {
		if strings.HasPrefix(a, "www.nazhumi.com") {
			asked++
			if strings.Contains(a, "private-name") {
				t.Error("the price service learned the domain")
			}
		}
	}
	if asked != 2 {
		t.Error(asked, "questions")
	}
	if e := call(t, s, "open", obj{"suffix": "com", "registrar": "steady"}, nil); e != "" || n.Log()[len(n.Log())-1] != "open https://steady.example/x?a=1&b=2" {
		t.Error(e, n.Log())
	}
	for _, r := range []string{"coupon", "nobody", "https://evil.example/"} {
		if e := call(t, s, "open", obj{"suffix": "com", "registrar": r}, nil); e == "" {
			t.Error(r, "opened")
		}
	}
	n.Set(func() { n.PricesDown = true })
	if e := call(t, s, "prices", obj{"suffix": "cn"}, nil); e != "价格服务暂时不可用" {
		t.Error(e)
	}
	s.prices.now = func() time.Time { return time.Now().Add(2 * time.Hour) }
	if e := call(t, s, "prices", obj{"suffix": "com"}, &p); e != "" || p.Stale == "" || len(p.Quotes) != 4 {
		t.Error(e, p)
	}
}

func TestSaved(t *testing.T) {
	_, s, dir := fake(t)
	type state struct {
		Suffixes  []string
		Favorites []Favorite
		Error     string
	}
	see := func(s *Service) (v state) { t.Helper(); call(t, s, "state", nil, &v); return }
	if v := see(s); !slices.Contains(v.Suffixes, "cn") || v.Favorites == nil {
		t.Error(v)
	}
	if e := call(t, s, "suffixes", obj{"suffixes": []string{".CN", "com", "中国", "cn", "co.uk"}}, nil); e != "" {
		t.Error(e)
	}
	for _, bad := range [][]string{{}, {"nosuchtld"}, {"example.com"}, {"github.io"}} {
		if e := call(t, s, "suffixes", obj{"suffixes": bad}, nil); e == "" {
			t.Error(bad)
		}
	}
	call(t, s, "check", obj{"text": "taken.cn"}, nil)
	call(t, s, "favorite", obj{"text": "taken.cn", "on": true}, nil)
	call(t, s, "favorite", obj{"text": "taken.cn", "on": true}, nil)
	call(t, s, "favorite", obj{"text": "broken.com", "on": true}, nil)
	call(t, s, "check", obj{"text": "broken.com"}, nil)
	v := see(NewService(dir, "secret"))
	if strings.Join(v.Suffixes, " ") != "cn com 中国 co.uk" || len(v.Favorites) != 2 || v.Favorites[0].Result.Expires != "2027-01-20" || v.Favorites[1].Result.Status != Unknown {
		t.Errorf("%+v", v)
	}
	call(t, s, "favorite", obj{"text": "taken.cn", "on": false}, nil)
	if v := see(s); len(v.Favorites) != 1 {
		t.Error(v)
	}
	os.WriteFile(filepath.Join(dir, "domains.json"), []byte("{"), 0600)
	broken := NewService(dir, "secret")
	if see(broken).Error == "" || call(t, broken, "favorite", obj{"text": "a.cn", "on": true}, nil) == "" {
		t.Error("a damaged file was overwritten")
	}
}

func TestToken(t *testing.T) {
	_, s, _ := fake(t)
	r := httptest.NewRequest("GET", "/local/state", nil)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Error(w.Code)
	}
}

// With REAL=1: the registries and the price service themselves.
// Leaves out .hk, which stops answering after a few questions.
func TestReal(t *testing.T) {
	if os.Getenv("REAL") == "" {
		t.Skip("set REAL=1")
	}
	s := NewService(t.TempDir(), "secret")
	var wg sync.WaitGroup
	for d, want := range map[string]string{"baidu.cn": Taken, "zzqxjvkw83jd.cn": Free, "baidu.com.cn": Taken, "zzqxjvkw83jd.com.cn": Free, "gov.cn.cn": "", "google.com": Taken, "zzqxjvkw83jd.com": Free,
		"google.io": Taken, "zzqxjvkw83jd.io": Free, "google.co": Taken, "zzqxjvkw83jd.co": Free, "google.ai": Taken, "zzqxjvkw83jd.ai": Free, "google.de": Taken, "zzqxjvkw83jd.de": Free,
		"google.jp": Taken, "zzqxjvkw83jd.jp": Free, "google.dev": Taken, "zzqxjvkw83jd.dev": Free, "google.co.uk": Taken, "zzqxjvkw83jd.co.uk": Free,
		"baidu.top": Taken, "zzqxjvkw83jd.top": Free, "abc.xyz": Taken, "zzqxjvkw83jd.me": Free, "google.me": Taken, "中文.com": Taken, "google.us": Taken, "zzqxjvkw83jd.us": Free, "google.so": Taken, "google.gg": Taken} {
		wg.Go(func() {
			n, err := parseName(d)
			if err != nil {
				t.Error(err)
				return
			}
			start := time.Now()
			r := s.check(context.Background(), n, true)
			t.Logf("%-20s %-8s %s %s %s %s %v", d, r.Status, r.Registrar, r.Created, r.Expires, r.Error, time.Since(start).Round(time.Millisecond))
			if want != "" && r.Status != want {
				t.Error(d, r.Status, want)
			}
		})
	}
	wg.Wait()
	for _, x := range []string{"cn", "com", "中国"} {
		p, err := s.prices.of(context.Background(), x)
		t.Log(x, len(p.Quotes), err)
		if err != nil || len(p.Quotes) < 5 {
			t.Error(x)
		}
	}
}
