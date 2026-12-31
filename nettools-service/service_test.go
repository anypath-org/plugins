package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func TestTarget(t *testing.T) {
	for text, want := range map[string]struct {
		host string
		port int
	}{
		"example.com": {"example.com", 0}, " example.com:22 ": {"example.com", 22}, "https://example.com/a?b": {"example.com", 0},
		"1.1.1.1": {"1.1.1.1", 0}, "[::1]:80": {"::1", 80}, "[::1]": {"::1", 0}, "::1": {"::1", 0}, "http://a.b:8080/x": {"a.b", 8080},
	} {
		h, p, err := target(text)
		if err != nil || h != want.host || p != want.port {
			t.Errorf("%q: %q %d %v", text, h, p, err)
		}
	}
	for _, text := range []string{"", "a b", "x:0", "x:99999", "x:y", "a@b"} {
		if _, _, err := target(text); err == nil {
			t.Errorf("%q accepted", text)
		}
	}
}

func TestPingThisComputer(t *testing.T) {
	r, err := ping(context.Background(), "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", *r)
	if r.Way == "ICMP" {
		// Windows measures in steps, so a reply from this computer may take 0.
		if r.Error != "" || r.MS < 0 || r.MS > 1000 {
			t.Fatalf("%+v", *r)
		}
	} else if os.Getenv("RUNNER_OS") == "Windows" || os.Getenv("RUNNER_OS") == "macOS" {
		t.Fatal("no ICMP on this system")
	}
}

func TestPingPort(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	r, err := ping(context.Background(), ln.Addr().String())
	if err != nil || r.Error != "" || !strings.HasPrefix(r.Way, "TCP ") || r.MS <= 0 {
		t.Fatalf("%+v %v", r, err)
	}
	ln.Close()
	r, _ = ping(context.Background(), ln.Addr().String())
	if r.Error != "端口没有开放" && r.Error != "超时" { // Windows retries a refused port
		t.Fatalf("%+v", r)
	}
	old := echo
	defer func() { echo = old }()
	echo = func(context.Context, netip.Addr, time.Duration) (time.Duration, error) { return 0, errNoICMP }
	if r, _ = ping(context.Background(), "127.0.0.1"); r.Way != "TCP 443" {
		t.Fatalf("%+v", r)
	}
}

// server answers DNS on UDP and TCP.
func server(t *testing.T) string {
	answer := func(q []byte, tcp bool) []byte {
		var m dnsmessage.Message
		if m.Unpack(q) != nil {
			return nil
		}
		m.Response = true
		name := m.Questions[0].Name
		h := dnsmessage.ResourceHeader{Name: name, Class: dnsmessage.ClassINET}
		switch strings.TrimSuffix(name.String(), ".") {
		case "none.example":
			m.RCode = dnsmessage.RCodeNameError
		case "refused.example":
			m.RCode = dnsmessage.RCodeRefused
		case "empty.example":
		case "long.example":
			if m.Truncated = !tcp; tcp {
				m.Answers = []dnsmessage.Resource{{Header: h, Body: &dnsmessage.TXTResource{TXT: []string{strings.Repeat("a", 200), "b"}}}}
			}
		default:
			c := dnsmessage.MustNewName("alias.example.")
			m.Answers = []dnsmessage.Resource{{Header: h, Body: &dnsmessage.CNAMEResource{CNAME: c}}, {Header: h, Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 9}}}, {Header: h, Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 1}}}}
		}
		b, err := m.Pack()
		if err != nil {
			t.Error(err)
		}
		return b
	}
	var pc net.PacketConn
	var ln net.Listener
	// TCP first: Windows keeps whole ranges of its ports for itself, and
	// hands them out for UDP.
	for i := 0; pc == nil; i++ {
		var err error
		if ln, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
			t.Fatal(err)
		}
		if pc, err = net.ListenPacket("udp", ln.Addr().String()); err != nil {
			pc = nil
			ln.Close()
			if i == 20 {
				t.Fatal(err)
			}
		}
	}
	t.Cleanup(func() { pc.Close(); ln.Close() })
	go func() {
		b := make([]byte, 1500)
		for dropped := false; ; {
			n, from, err := pc.ReadFrom(b)
			if err != nil {
				return
			}
			if strings.Contains(string(b[:n]), "lossy") && !dropped {
				dropped = true
				continue
			}
			pc.WriteTo([]byte("junk"), from)
			pc.WriteTo(answer(b[:n], false), from)
		}
	}()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			b := make([]byte, 1500)
			n, _ := c.Read(b)
			for n < 2 || n < 2+int(b[0])<<8+int(b[1]) {
				k, err := c.Read(b[n:])
				if err != nil {
					break
				}
				n += k
			}
			a := answer(b[2:n], true)
			c.Write(append([]byte{byte(len(a) >> 8), byte(len(a))}, a...))
			c.Close()
		}
	}()
	return pc.LocalAddr().String()
}

func TestDNS(t *testing.T) {
	at := server(t)
	for _, c := range []struct{ name, kind, records, note, err string }{
		{"www.example", "A", "192.0.2.1,192.0.2.9", "", ""},
		{"https://www.example/x", "CNAME", "alias.example", "", ""},
		{"lossy.example", "A", "192.0.2.1,192.0.2.9", "", ""},
		{"long.example", "TXT", strings.Repeat("a", 200) + "b", "", ""},
		{"none.example", "A", "", "没有这个域名", ""},
		{"empty.example", "MX", "", "没有这种记录", ""},
		{"refused.example", "A", "", "", "服务器拒绝回答"},
	} {
		r, err := lookup(context.Background(), at, c.name, c.kind)
		if err != nil || strings.Join(r.Records, ",") != c.records || r.Note != c.note || r.Error != c.err {
			t.Errorf("%s %s: %+v %v", c.name, c.kind, r, err)
		}
	}
	for _, bad := range [][3]string{{"dns.example", "a.com", "A"}, {"", "a b", "A"}, {"", "a.com", "ANY"}} {
		if _, err := lookup(context.Background(), bad[0], bad[1], bad[2]); err == nil {
			t.Error(bad)
		}
	}
	for ip, want := range map[string]string{"198.18.3.4": "虚拟地址", "127.0.0.1": "指向本机", "0.0.0.0": "指向本机", "10.1.1.1": "局域网", "1.1.1.1": ""} {
		if got := oddAddress([]string{ip}); !strings.Contains(got, want) || want == "" && got != "" {
			t.Error(ip, got)
		}
	}
}

func TestRoutes(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer site.Close()
	used := 0
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { used++; w.WriteHeader(200) }))
	defer proxy.Close()
	old := proxyOf
	defer func() { proxyOf = old }()
	proxyOf = func(*url.URL) (*url.URL, error) {
		return url.Parse(strings.Replace(proxy.URL, "//", "//me:secret@", 1))
	}
	if a := proxyAddress(); strings.Contains(a, "secret") || a == "" {
		t.Fatal(a)
	}
	if v := visit(context.Background(), false, site.URL); v.Status != 204 || v.MS < 1 || used != 0 {
		t.Fatalf("%+v %d", v, used)
	}
	if v := visit(context.Background(), true, site.URL); v.Status != 200 || used != 1 {
		t.Fatalf("%+v %d", v, used)
	}
	proxy.Close()
	if v := visit(context.Background(), true, site.URL); v.Error != "代理没有运行" {
		t.Fatalf("%+v", v)
	}
	proxyOf = func(*url.URL) (*url.URL, error) { return nil, nil }
	s := NewService(t.TempDir(), "k")
	if _, err := s.operation(context.Background(), "site", []byte(`{"proxy":true,"url":"a.com"}`)); err == nil {
		t.Fatal("went without the proxy")
	}
}

type web func(*http.Request) (*http.Response, error)

func (f web) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestExitIP(t *testing.T) {
	old := client
	defer func() { client = old }()
	body := ""
	client = func(bool) *http.Client {
		return &http.Client{Transport: web(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
		})}
	}
	body = `{"ret":"ok","data":{"ip":"192.0.2.1","location":["中国","上海","上海","","电信"]}}`
	if e, err := exitIP(context.Background(), false, "cn"); err != nil || *e != (Exit{IP: "192.0.2.1", Where: "中国 上海 电信"}) {
		t.Fatal(e, err)
	}
	body = "h=x\nip=2001:db8::1\nloc=JP\n"
	if e, err := exitIP(context.Background(), false, "world"); err != nil || *e != (Exit{IP: "2001:db8::1", Country: "JP"}) {
		t.Fatal(e, err)
	}
	body = "<html>login</html>"
	for _, p := range []string{"cn", "world", "x"} {
		if _, err := exitIP(context.Background(), false, p); err == nil {
			t.Fatal(p)
		}
	}
}

func TestIPInfo(t *testing.T) {
	oldClient, oldReverse, oldResolve, oldProxy := client, reverse, resolve, proxyOf
	defer func() { client, reverse, resolve, proxyOf = oldClient, oldReverse, oldResolve, oldProxy }()
	proxyOf = func(*url.URL) (*url.URL, error) { return nil, nil }
	reverse = func(context.Context, string) string { return "host.example" }
	asked := make(chan string, 100)
	world, china := "", ""
	status := 200
	fails := false // the direct route
	client = func(proxy bool) *http.Client {
		return &http.Client{Transport: web(func(r *http.Request) (*http.Response, error) {
			asked <- r.URL.Host
			body, code := world, status
			if r.URL.Host == "whois.pconline.com.cn" {
				body, _ = simplifiedchinese.GBK.NewEncoder().String(china)
				code = 200
			} else if fails && !proxy {
				return nil, context.DeadlineExceeded
			}
			return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
		})}
	}
	look := func(text, language string) Place {
		t.Helper()
		p, err := ipInfo(context.Background(), text, language)
		if err != nil {
			t.Fatal(text, err)
		}
		if p.All == nil {
			t.Fatal("no list")
		}
		return *p
	}
	same := func(got, want Place) {
		t.Helper()
		got.All = nil
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%+v", got)
		}
	}

	// Never asked about: these say nothing to others.
	for text, note := range map[string]string{
		"192.168.1.1": "这是局域网地址", "10.0.0.1:80": "这是局域网地址", "fe80::1%eth0": "这是局域网地址", "::ffff:10.0.0.1": "这是局域网地址", "127.0.0.1": "这是本机地址", "[::1]:80": "这是本机地址",
		"198.18.0.9": "这是代理软件给的虚拟地址，不是真实结果", "100.100.1.1": "这是运营商内部的共享地址，Tailscale 等组网软件也用它", "224.0.0.1": "这是组播地址", "0.0.0.0": "这是保留地址，不在公网上使用", "255.255.255.255": "这是保留地址，不在公网上使用", "2001:db8::1": "这是保留地址，不在公网上使用",
	} {
		if p := look(text, ""); p.Note != note || p.Name != "" {
			t.Errorf("%s: %+v", text, p)
		}
	}
	if len(asked) != 0 {
		t.Fatal("asked about a private address")
	}

	world = `{"success":true,"country_code":"CN","region":"江苏省","city":"南京","connection":{"asn":4134,"org":"Chinanet","isp":"China Telecom","type":"isp"}}`
	china = `{"pro":"江苏省","city":"南京市","addr":"江苏省南京市 电信"}`
	same(look("114.114.114.114", ""), Place{IP: "114.114.114.114", Country: "CN", Region: "江苏省南京市", Carrier: "电信", ISP: "China Telecom", Org: "Chinanet", ASN: 4134, Kind: "isp", Name: "host.example"})
	world = strings.NewReplacer("江苏省", "Jiangsu", "南京", "Nanjing").Replace(world)
	if p := look("114.114.114.114", "en"); p.Region != "Jiangsu" || p.City != "Nanjing" || p.Carrier != "电信" {
		t.Fatalf("%+v", p)
	}
	china = `{"pro":"北京市","city":"北京市","addr":"北京市 移动"}`
	if p := look("117.136.0.1", ""); p.Region != "北京市" || p.Carrier != "移动" {
		t.Fatalf("%+v", p)
	}
	// One service is enough.
	world = "<html>"
	same(look("117.136.0.1", ""), Place{IP: "117.136.0.1", Country: "CN", Region: "北京市", Carrier: "移动", Name: "host.example"})
	world, china = `{"success":true,"country_code":"SG","region":"新加坡","city":"新加坡","connection":{}}`, "<html>"
	same(look("8.8.8.8", ""), Place{IP: "8.8.8.8", Country: "SG", Region: "新加坡", Name: "host.example"})
	// IPv6 is known to the first only.
	for len(asked) > 0 {
		<-asked
	}
	look("2400:3200::1", "")
	if len(asked) != 1 || <-asked != "ipwho.is" {
		t.Fatal("asked others")
	}

	resolve = func(_ context.Context, host string) ([]netip.Addr, error) {
		if host != "xn--fsqu00a.example" {
			return nil, notFound("")
		}
		return []netip.Addr{netip.MustParseAddr("2400:3200::1"), netip.MustParseAddr("::ffff:8.8.8.8")}, nil
	}
	if p := look("https://例子.example/a", ""); p.IP != "8.8.8.8" || strings.Join(p.All, " ") != "8.8.8.8 2400:3200::1" {
		t.Fatalf("%+v", p)
	}

	want := func(text, message string) {
		t.Helper()
		if _, err := ipInfo(context.Background(), text, ""); err == nil || err.Error() != message {
			t.Fatal(text, err)
		}
	}
	want("nowhere.example", "没有这个域名")
	want("", "请输入 IP 或域名")
	want("a b", "请输入 IP 或域名")
	status = 429
	want("8.8.8.8", "今天查得太多，查询服务暂时不再回答，明天再试")
	status, world = 200, `{"success":false,"message":"Reserved range"}`
	want("8.8.8.8", "查询服务没有这个地址的资料")
	world, fails = `{"success":true,"country_code":"US","connection":{}}`, true
	want("8.8.8.8", "超时")
	proxyOf = func(*url.URL) (*url.URL, error) { return url.Parse("http://127.0.0.1:1") }
	if p := look("8.8.8.8", ""); p.Country != "US" {
		t.Fatalf("%+v", p)
	}
}

func TestSpeed(t *testing.T) {
	oldClient, oldTime, oldWarm, oldQuiet := client, speedTime, speedWarm, speedQuiet
	defer func() { client, speedTime, speedWarm, speedQuiet = oldClient, oldTime, oldWarm, oldQuiet }()
	speedTime, speedWarm, speedQuiet = 700*time.Millisecond, 100*time.Millisecond, 500*time.Millisecond
	refuse := false
	var lag atomic.Int64
	lag.Store(5)
	at := func(name string) point {
		p, err := speedPoint(name, "https://own.example/file", false)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	client = func(bool) *http.Client {
		return &http.Client{Transport: web(func(r *http.Request) (*http.Response, error) {
			if refuse {
				return &http.Response{StatusCode: 429, Body: http.NoBody, Request: r}, nil
			}
			if strings.HasPrefix(r.URL.String(), flare+"cdn-cgi/") || strings.HasSuffix(r.URL.Path, "/small") {
				time.Sleep(time.Duration(lag.Load()) * time.Millisecond)
				h := http.Header{}
				if strings.Contains(r.URL.Host, "cloudflare") {
					h.Set("CF-RAY", "a707da1d8cd5fdcb-HKG")
				}
				return &http.Response{StatusCode: 200, Header: h, Body: http.NoBody, Request: r}, nil
			}
			if r.Method == "POST" {
				b := make([]byte, 100_000)
				for r.Context().Err() == nil {
					time.Sleep(10 * time.Millisecond)
					if _, err := io.ReadFull(r.Body, b); err != nil {
						break
					}
				}
				return &http.Response{StatusCode: 200, Body: http.NoBody, Request: r}, r.Context().Err()
			}
			pr, pw := io.Pipe()
			go func() {
				for r.Context().Err() == nil { // 6 × 200 KB / 10 ms
					time.Sleep(10 * time.Millisecond)
					pw.Write(make([]byte, 200_000))
				}
				pw.CloseWithError(r.Context().Err())
			}()
			return &http.Response{StatusCode: 200, Body: pr, Request: r}, nil
		})}
	}
	wait := func(s *speed) SpeedState {
		for range 400 {
			if v := s.state(); v.Step == "done" {
				return v
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("never ended")
		return SpeedState{}
	}
	s := startSpeed(at("world"))
	for s.state().Step == "ping" {
		time.Sleep(time.Millisecond)
	}
	lag.Store(60) // the line is busy now
	r := wait(s)
	if r.Ping < 5 || r.Ping > 50 || r.DownPing < 60 || r.UpPing < 60 || r.Where != "Cloudflare 香港" {
		t.Fatalf("%+v", r)
	}
	if r.Error != "" || r.Down < 50 || r.Down > 2000 || r.Up < 25 || r.Up > 1200 || r.Used < 1_000_000 {
		t.Fatalf("%+v", r)
	}
	if r = wait(startSpeed(at("own"))); r.Up != 0 || !r.NoUp || r.Error != "" {
		t.Fatalf("%+v", r)
	}
	s = startSpeed(at("cn"))
	time.Sleep(50 * time.Millisecond)
	s.cancel()
	if r = wait(s); r.Error != "已停止" {
		t.Fatalf("%+v", r)
	}
	speedTime = time.Hour
	s = startSpeed(at("cn")) // nobody asks
	time.Sleep(time.Second)
	if r = s.state(); r.Step != "done" {
		t.Fatalf("%+v", r)
	}
	refuse = true
	if r = wait(startSpeed(at("cn"))); !strings.Contains(r.Error, "拒绝") {
		t.Fatalf("%+v", r)
	}
}

func TestSpeedPoints(t *testing.T) {
	if p, _ := speedPoint("cn", "", true); p.most != mostAll || p.proxy {
		t.Errorf("%+v", p)
	}
	// Cloudflare stays rationed.
	if p, _ := speedPoint("proxy", "", true); p.most != mostUsed || !p.proxy {
		t.Errorf("%+v", p)
	}
	for _, name := range []string{"", "own", "x"} {
		if _, err := speedPoint(name, "", false); err == nil {
			t.Error(name)
		}
	}
	gbk, _ := simplifiedchinese.GBK.NewEncoder().String(`{"ip":"192.0.2.1","addr":"天津市 联通"}`)
	if at := placeOf(strings.NewReader(gbk)); at != "天津市 联通" {
		t.Error(at)
	}
	if at := placeOf(strings.NewReader("<html>")); at != "" {
		t.Error(at)
	}
}

// REAL=1 measures on the real network.
func TestReal(t *testing.T) {
	if os.Getenv("REAL") == "" {
		t.Skip()
	}
	for _, text := range []string{"114.114.114.114", "8.8.8.8", "2400:3200::1", "www.baidu.com"} {
		p, err := ipInfo(context.Background(), text, "")
		t.Logf("%+v %v", p, err)
	}
	for _, name := range []string{"cn", "world"} {
		p, _ := speedPoint(name, "", false)
		s := startSpeed(p)
		for s.state().Step != "done" {
			time.Sleep(100 * time.Millisecond)
		}
		t.Logf("%s %+v", name, s.state())
	}
}

func TestService(t *testing.T) {
	dir := t.TempDir()
	s := NewService(dir, "key")
	call := func(method, path, body, token string) (int, string) {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("X-AnyPath-Token", token)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	for _, c := range [][3]string{{"GET", "/local/state", "wrong"}, {"GET", "/svc/nettools/state", "key"}} {
		if code, _ := call(c[0], c[1], "", c[2]); code != 403 {
			t.Error(c, code)
		}
	}
	if code, body := call("POST", "/local/settings", `{"sites":["a.com","https://a.com","http://b.com/x"],"dns":"9.9.9.9:53","speed":""}`, "key"); code != 200 {
		t.Fatal(body)
	}
	s = NewService(dir, "key")
	if _, body := call("GET", "/local/state", "", "key"); !strings.Contains(body, `"sites":["https://a.com","http://b.com/x"],"dns":"9.9.9.9"`) {
		t.Fatal(body)
	}
	for _, body := range []string{`{"sites":["ftp://a"]}`, `{"sites":[],"dns":"dns.example"}`, `{"sites":[],"speed":"x://"}`, `[`} {
		if code, _ := call("POST", "/local/settings", body, "key"); code != 400 {
			t.Error(body, code)
		}
	}
	os.WriteFile(filepath.Join(dir, "nettools.json"), []byte("{"), 0600)
	s = NewService(dir, "key")
	if code, _ := call("POST", "/local/settings", `{"sites":[]}`, "key"); code != 400 {
		t.Error("overwrote a damaged file")
	}
}

func TestReason(t *testing.T) {
	for want, err := range map[string]error{"超时": context.DeadlineExceeded, "没有这个域名": &net.DNSError{IsNotFound: true}, "域名解析失败": &net.DNSError{}, "连接失败": errors.New("x"), "连接被中断": io.ErrUnexpectedEOF} {
		if got := reason(err); got != want {
			t.Error(want, got)
		}
	}
}
