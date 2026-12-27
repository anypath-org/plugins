package main

import (
	"bufio"
	"bytes"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"anypath.org/plugins/mail-service/fakemail"
	"github.com/emersion/go-imap/v2"
	"golang.org/x/net/http/httpproxy"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

const me = "me@example.com"

func TestMain(m *testing.M) {
	useKeyring = false
	checkEvery, pollEvery, gather = 300*time.Millisecond, 300*time.Millisecond, 100*time.Millisecond
	retryFirst, retryLast, retryAuth = 50*time.Millisecond, 200*time.Millisecond, 200*time.Millisecond
	settle = []time.Duration{10 * time.Millisecond, 50 * time.Millisecond}
	os.Exit(m.Run())
}

type rig struct {
	*Service
	t    *testing.T
	mail *fakemail.Server
	data string

	nmu     sync.Mutex
	notices []string
}

func newRig(t *testing.T, proxy *httpproxy.Config, caps ...imap.Cap) *rig {
	t.Helper()
	m, err := fakemail.Start(me, caps...)
	if err != nil {
		t.Fatal(err)
	}
	roots = x509.NewCertPool()
	roots.AppendCertsFromPEM(m.PEM)
	r := &rig{t: t, mail: m, data: t.TempDir()}
	r.start(proxy)
	t.Cleanup(r.stop)
	return r
}

func (r *rig) start(proxy *httpproxy.Config) {
	r.Service = NewService(r.data, "tok", proxy, func(id string, title, body bilingual) {
		r.nmu.Lock()
		defer r.nmu.Unlock()
		r.notices = append(r.notices, title.zh+"|"+body.zh)
	})
	r.Start()
}

func (r *rig) stop() {
	for _, a := range r.store.List() {
		r.forget(a.ID)
	}
}

func (r *rig) told() []string {
	r.nmu.Lock()
	defer r.nmu.Unlock()
	return append([]string{}, r.notices...)
}

func (r *rig) call(name string, in any) (int, map[string]any, []byte) {
	r.t.Helper()
	b, _ := json.Marshal(in)
	q := httptest.NewRequest("POST", "/local/"+name, bytes.NewReader(b))
	if in == nil {
		q = httptest.NewRequest("GET", "/local/"+name, nil)
	}
	q.Header.Set("X-AnyPath-Token", "tok")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, q)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out, w.Body.Bytes()
}

func (r *rig) good(name string, in any) map[string]any {
	r.t.Helper()
	code, out, raw := r.call(name, in)
	if code != 200 {
		r.t.Fatalf("%s: %d %s", name, code, raw)
	}
	return out
}

func (r *rig) bad(name string, in any, want string) {
	r.t.Helper()
	code, _, raw := r.call(name, in)
	if code == 200 || !strings.Contains(string(raw), want) {
		r.t.Fatalf("%s: %d %s, want %q", name, code, raw, want)
	}
}

type obj = map[string]any

func (r *rig) form() obj {
	return obj{"provider": "other", "email": me, "name": "张三", "password": fakemail.Password,
		"imap": obj{"host": "localhost", "port": r.mail.IMAP}, "smtp": obj{"host": "localhost", "port": r.mail.SMTP}}
}

// add adds the account and waits until its inbox is watched.
func (r *rig) add() string {
	r.t.Helper()
	id := r.good("account/add", r.form())["id"].(string)
	r.ready(id)
	return id
}

func (r *rig) ready(id string) {
	r.t.Helper()
	eventually(r.t, "watching", func() bool { return r.status(id)["state"] == "ok" })
}

func (r *rig) status(id string) obj {
	for _, a := range r.good("state", nil)["accounts"].([]any) {
		if a.(obj)["id"] == id {
			return a.(obj)
		}
	}
	return obj{}
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatal("never: " + what)
}

func simple(subject, body string) string {
	return "From: Ann <ann@example.org>\nTo: me@example.com\nSubject: " + subject + "\nMessage-ID: <" + subject + "@example.org>\nDate: Mon, 21 Dec 2026 10:00:00 +0800\n\n" + body + "\n"
}

func TestAccounts(t *testing.T) {
	r := newRig(t, nil)
	with := func(k string, v any) obj { f := r.form(); f[k] = v; return f }
	r.bad("account/add", with("password", "wrong"), "收信服务器：邮箱拒绝登录")
	r.bad("account/add", with("imap", obj{"host": "localhost", "port": 1}), "收信服务器：连不上")
	r.bad("account/add", with("smtp", obj{"host": "localhost", "port": 1}), "发信服务器：连不上")
	r.bad("account/add", with("imap", obj{"host": "a b", "port": 1}), "请填写收信")
	r.bad("account/add", with("email", "nobody"), "邮箱地址无效")
	// STARTTLS where there is none: no password in the clear.
	r.bad("account/add", with("imap", obj{"host": "localhost", "port": r.mail.IMAP, "starttls": true}), "收信服务器")
	if len(r.store.List()) != 0 {
		t.Fatal("saved a failed account")
	}
	f := with("smtp", obj{"host": "localhost", "port": r.mail.Submit, "starttls": true})
	id := r.good("account/add", f)["id"].(string)
	r.bad("account/add", r.form(), "已添加过")

	b, _ := os.ReadFile(filepath.Join(r.data, "accounts.json"))
	_, _, state := r.call("state", nil)
	if strings.Contains(string(b)+string(state), fakemail.Password+`"`) || strings.Contains(string(state), "sealed") {
		t.Fatal("password shown")
	}
	if runtime.GOOS != "windows" {
		for _, n := range []string{"accounts.json", "key"} {
			if fi, err := os.Stat(filepath.Join(r.data, n)); err != nil || fi.Mode().Perm() != 0600 {
				t.Fatal(n, fi, err)
			}
		}
	}
	// A name alone needs no server; another server needs the password again.
	f["id"], f["password"], f["name"], f["quiet"] = id, "", "李四", true
	r.good("account/edit", f)
	if a := r.status(id); a["name"] != "李四" || a["quiet"] != true {
		t.Fatal(a)
	}
	f["smtp"] = obj{"host": "localhost", "port": r.mail.SMTP}
	r.bad("account/edit", f, "重新填写密码")
	f["password"] = fakemail.Password
	r.good("account/edit", f)

	// Another process reads them again.
	r.stop()
	r.start(nil)
	r.ready(id)
	r.good("folders", obj{"account": id})
	r.good("account/remove", obj{"id": id})
	b, _ = os.ReadFile(filepath.Join(r.data, "accounts.json"))
	seen, _ := os.ReadFile(filepath.Join(r.data, "seen.json"))
	if strings.Contains(string(b)+string(seen), id) || strings.Contains(string(b), me) {
		t.Fatal("account left behind", string(b), string(seen))
	}
	r.bad("folders", obj{"account": id}, "没有这个账号")
}

func TestForbidden(t *testing.T) {
	r := newRig(t, nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/local/state", nil))
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
}

func TestProxy(t *testing.T) {
	seen := make(chan string, 20)
	refuse := false
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		seen <- q.Method + " " + q.Host
		if refuse {
			w.WriteHeader(403)
			return
		}
		up, err := net.Dial("tcp", strings.Replace(q.Host, "localhost", "127.0.0.1", 1))
		if err != nil {
			w.WriteHeader(502)
			return
		}
		c, _, _ := w.(http.Hijacker).Hijack()
		io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
		go func() { io.Copy(up, c); up.Close() }()
		io.Copy(c, up)
		c.Close()
	}))
	defer p.Close()
	// ProxyFunc never proxies localhost: the test asks for another name.
	n := network{&httpproxy.Config{HTTPSProxy: p.URL}}
	c, err := n.dial(t.Context(), "mail.test", 993, false)
	if err == nil {
		c.Close()
	}
	if got := <-seen; got != "CONNECT mail.test:993" {
		t.Fatal(got)
	}
	refuse = true
	if _, err := n.dial(t.Context(), "mail.test", 993, false); err == nil || !strings.Contains(err.Error(), "不走代理") {
		t.Fatal(err)
	}
	<-seen
	if _, err := n.dial(t.Context(), "127.0.0.1", 1, true); err == nil || len(seen) != 0 {
		t.Fatal("direct went through the proxy", err)
	}
	r := newRig(t, nil)
	via := (&url.URL{Scheme: "http", Host: strings.TrimPrefix(p.URL, "http://")})
	refuse = false
	conn, err := net.Dial("tcp", via.Host)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(conn, "CONNECT localhost:%d HTTP/1.1\r\nHost: localhost:%d\r\n\r\n", r.mail.IMAP, r.mail.IMAP)
	br := bufio.NewReader(conn)
	if _, err := http.ReadResponse(br, nil); err != nil {
		t.Fatal(err)
	}
	// What the proxy sent along with its answer is not lost.
	if _, err := n.secure(t.Context(), &buffered{conn, br}, "localhost"); err != nil {
		t.Fatal(err)
	}
}

func page1(r *rig, id, folder string, more obj) (int, []obj) {
	r.t.Helper()
	in := obj{"account": id, "folder": folder}
	for k, v := range more {
		in[k] = v
	}
	p := r.good("messages", in)
	out := []obj{}
	for _, x := range p["items"].([]any) {
		out = append(out, x.(obj))
	}
	return int(p["total"].(float64)), out
}

func TestReading(t *testing.T) {
	r := newRig(t, nil)
	for i := range 120 {
		r.mail.Add("INBOX", simple(fmt.Sprintf("n%03d", i), "text"), imap.FlagSeen)
	}
	unread := r.mail.Add("INBOX", simple("last", "needle here"))
	id := r.add()

	_, _, raw := r.call("folders", obj{"account": id})
	var fs []Folder
	json.Unmarshal(raw, &fs)
	got := ""
	for _, f := range fs {
		got += f.Role + ":" + f.Path + ":" + fmt.Sprint(f.Unseen) + " "
	}
	if got != "inbox:INBOX:1 drafts:Drafts:0 sent:Sent Messages:0 junk:Junk:0 trash:Deleted Messages:0 :其他文件夹:0 " {
		t.Fatal(got)
	}
	n, l := page1(r, id, "INBOX", nil)
	if n != 121 || len(l) != 50 || l[0]["subject"] != "last" || l[0]["seen"] != false || l[1]["seen"] != true {
		t.Fatal(n, len(l), l[0])
	}
	if n, l = page1(r, id, "INBOX", obj{"offset": 100}); n != 121 || len(l) != 21 || l[20]["subject"] != "n000" {
		t.Fatal(n, len(l))
	}
	if n, l = page1(r, id, "INBOX", obj{"query": "needle"}); n != 1 || len(l) != 1 || l[0]["subject"] != "last" {
		t.Fatal(n, l)
	}
	if n, l = page1(r, id, "INBOX", obj{"query": "没有这个"}); n != 0 || len(l) != 0 {
		t.Fatal(n, l)
	}
	if n, l = page1(r, id, "其他文件夹", nil); n != 0 || len(l) != 0 {
		t.Fatal(n, l)
	}

	// Reading leaves a mail unread; the view marks it.
	at := obj{"account": id, "folder": "INBOX", "uids": []uint32{unread}}
	do := func(name string, more obj) {
		t.Helper()
		in := obj{}
		for _, m := range []obj{at, more} {
			for k, v := range m {
				in[k] = v
			}
		}
		r.good(name, in)
	}
	r.good("message", obj{"account": id, "folder": "INBOX", "uid": unread})
	first := func() obj { _, l := page1(r, id, "INBOX", nil); return l[0] }
	if first()["seen"] != false {
		t.Fatal("reading marked it")
	}
	do("flag", obj{"flag": "seen", "on": true})
	do("flag", obj{"flag": "flagged", "on": true})
	if m := first(); m["seen"] != true || m["flagged"] != true {
		t.Fatal(m)
	}
	do("flag", obj{"flag": "flagged", "on": false})
	if first()["flagged"] != false {
		t.Fatal("still flagged")
	}

	// The server ends idle connections: the next operation reconnects.
	r.mail.Cut()
	do("move", obj{"target": "其他文件夹"})
	if n, _ := page1(r, id, "INBOX", nil); n != 120 {
		t.Fatal("count after moving", n)
	}
	if first()["subject"] == "last" || r.mail.Count("其他文件夹") != 1 {
		t.Fatal("not moved")
	}
	r.mail.Cut()
	_, l = page1(r, id, "其他文件夹", nil)
	at = obj{"account": id, "folder": "其他文件夹", "uids": []any{l[0]["uid"]}}
	do("delete", nil)
	if r.mail.Count("其他文件夹") != 0 || r.mail.Count("Deleted Messages") != 1 {
		t.Fatal("not in the trash")
	}
	_, l = page1(r, id, "Deleted Messages", nil)
	at = obj{"account": id, "folder": "Deleted Messages", "uids": []any{l[0]["uid"]}}
	r.bad("delete", at, "已在")
	do("delete", obj{"forever": true})
	if r.mail.Count("Deleted Messages") != 0 {
		t.Fatal("not deleted")
	}
	r.bad("message", obj{"account": id, "folder": "INBOX", "uid": 9999}, "已不在此文件夹")
	r.bad("messages", obj{"account": id, "folder": "没有"}, "拒绝了操作")
	r.good("folders", obj{"account": id}) // and goes on
}

// 163 and 126 have UIDPLUS but neither MOVE nor IDLE; others have nothing.
func TestOldServers(t *testing.T) {
	for _, caps := range [][]imap.Cap{{imap.CapUIDPlus}, {imap.CapID}} {
		t.Run(string(caps[0]), func(t *testing.T) {
			r := newRig(t, nil, caps...)
			for _, n := range []string{"a", "b", "c"} {
				r.mail.Add("INBOX", simple(n, "x"))
			}
			id := r.add()
			_, l := page1(r, id, "INBOX", nil)
			one := obj{"account": id, "folder": "INBOX", "uids": []any{l[1]["uid"]}, "target": "没有这个文件夹"}
			r.bad("move", one, "拒绝了操作")
			if n := r.mail.Count("INBOX"); n != 3 {
				t.Fatal("lost a mail that could not be copied", n)
			}
			if _, l := page1(r, id, "INBOX", nil); len(l) != 3 {
				t.Fatal(l)
			}
			one["target"] = "其他文件夹"
			r.good("move", one)
			if _, l := page1(r, id, "INBOX", nil); len(l) != 2 || l[0]["subject"] != "c" || l[1]["subject"] != "a" || r.mail.Count("其他文件夹") != 1 {
				t.Fatal(l)
			}
			r.good("delete", obj{"account": id, "folder": "INBOX", "uids": []any{l[0]["uid"]}})
			if r.mail.Count("INBOX") != 1 || r.mail.Count("Deleted Messages") != 1 {
				t.Fatal("not deleted")
			}
			// Without UIDPLUS the server does not tell where the draft went.
			d := r.good("draft", obj{"account": id, "text": "x"})["draft"]
			d2 := r.good("draft", obj{"account": id, "text": "y", "draft": d})["draft"]
			if d == nil || d2 == nil || r.mail.Count("Drafts") != 1 {
				t.Fatal(d, d2)
			}
			// Found by asking.
			r.mail.Add("INBOX", simple("new", "x"))
			eventually(t, "a notice", func() bool { return len(r.told()) == 1 })
		})
	}
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func TestChinese(t *testing.T) {
	r := newRig(t, nil)
	gbk, _ := simplifiedchinese.GB18030.NewEncoder().String("你好，镕")
	big5, _ := traditionalchinese.Big5.NewEncoder().String("繁體中文")
	bytes := []byte(gbk)
	// A character cut in two between encoded words, as some programs do.
	split := "=?gb2312?B?" + base64.StdEncoding.EncodeToString(bytes[:3]) + "?=\n =?gb2312?B?" + base64.StdEncoding.EncodeToString(bytes[3:]) + "?="
	r.mail.Add("INBOX", "From: =?GBK?B?"+b64(gbk)+"?= <a@b.cn>\nTo: me@example.com\nSubject: "+split+"\nContent-Type: text/plain; charset=gb2312\nContent-Transfer-Encoding: base64\n\n"+b64(gbk)+"\n")
	r.mail.Add("INBOX", "From: =?big5?B?"+b64(big5)+"?= <a@b.tw>\nSubject: =?big5?B?"+b64(big5)+"?=\nContent-Type: text/html; charset=big5\nContent-Transfer-Encoding: base64\n\n"+b64("<p>"+big5+"</p>")+"\n")
	// Nothing declared.
	r.mail.Add("INBOX", "From: "+gbk+" <a@b.cn>\nSubject: "+gbk+"\n\n"+gbk+"\n")
	id := r.add()
	_, l := page1(r, id, "INBOX", nil)
	name := func(m obj) any { return m["from"].([]any)[0].(obj)["name"] }
	for i, want := range []string{"你好，镕", "繁體中文", "你好，镕"} {
		if l[i]["subject"] != want || name(l[i]) != want {
			t.Fatal(i, l[i])
		}
		m := r.good("message", obj{"account": id, "folder": "INBOX", "uid": l[i]["uid"]})
		if m["subject"] != want || name(m) != want || !strings.Contains(m["text"].(string), want) {
			t.Fatal(i, m)
		}
		if i == 1 && !strings.Contains(m["html"].(string), want) {
			t.Fatal(m)
		}
	}
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

func rich() string {
	return `From: Ann <ann@example.org>
To: me@example.com
Subject: rich
Content-Type: multipart/mixed; boundary=A

--A
Content-Type: multipart/related; boundary=B

--B
Content-Type: multipart/alternative; boundary=C

--C
Content-Type: text/plain; charset=utf-8

plain words
--C
Content-Type: text/html; charset=utf-8

<html><head><style>body{display:none}</style></head><body bgcolor="#ffffff"><p style="color:red;position:fixed">rich words</p><img src="cid:pic@x"><img src="http://track.example/a.png"></body></html>
--C--
--B
Content-Type: image/png
Content-ID: <pic@x>
Content-Transfer-Encoding: base64

` + png + `
--B--
--A
Content-Type: application/pdf; name="=?utf-8?B?` + b64("报告.pdf") + `?="
Content-Disposition: attachment; filename="=?utf-8?B?` + b64("报告.pdf") + `?="
Content-Transfer-Encoding: base64

` + b64("pdf data") + `
--A
Content-Type: application/octet-stream
Content-Disposition: attachment; filename="../../evil.exe"

x
--A--
`
}

func TestParts(t *testing.T) {
	for _, broken := range []bool{false, true} {
		t.Run(fmt.Sprint("broken=", broken), func(t *testing.T) {
			r := newRig(t, nil)
			uid := r.mail.Add("INBOX", rich())
			id := r.add()
			r.mail.With(func() { r.mail.NoStructure = broken })
			at := obj{"account": id, "folder": "INBOX", "uid": uid}
			m := r.good("message", at)
			h := m["html"].(string)
			if !strings.Contains(h, "rich words") || !strings.Contains(h, "data:image/png;base64,"+png) || strings.Contains(h, "track.example") ||
				strings.Contains(h, "position") || strings.Contains(h, "display:none") || m["remote"] != true || !strings.Contains(m["text"].(string), "plain words") {
				t.Fatal(m)
			}
			list := m["attachments"].([]any)
			if len(list) != 2 || list[0].(obj)["name"] != "报告.pdf" {
				t.Fatal(list)
			}
			at["images"] = true
			if m = r.good("message", at); !strings.Contains(m["html"].(string), "https://track.example/a.png") {
				t.Fatal(m["html"])
			}
			dir := t.TempDir()
			r.bad("settings", obj{"dir": filepath.Join(dir, "none")}, "目录不存在")
			r.good("settings", obj{"dir": dir})
			for i, want := range []string{"报告.pdf", "报告 (2).pdf"} {
				x := r.good("save", obj{"account": id, "folder": "INBOX", "uid": uid, "part": list[0].(obj)["part"]})
				b, _ := os.ReadFile(filepath.Join(dir, want))
				if x["name"] != want || string(b) != "pdf data" {
					t.Fatal(i, x, string(b))
				}
			}
			x := r.good("save", obj{"account": id, "folder": "INBOX", "uid": uid, "part": list[1].(obj)["part"]})
			if filepath.Dir(x["path"].(string)) != dir || !strings.HasSuffix(x["path"].(string), "evil.exe") {
				t.Fatal(x)
			}
			r.bad("save", obj{"account": id, "folder": "INBOX", "uid": uid, "part": "9.9"}, "找不到")
			r.bad("save", obj{"account": id, "folder": "INBOX", "uid": uid, "part": "1]"}, "无效")
			r.bad("reveal", obj{"path": "/etc/passwd"}, "找不到")
		})
	}
}

func TestNames(t *testing.T) {
	for in, want := range map[string]string{
		"a/b\\c.txt": "a_b_c.txt", "..": "附件", "": "附件", "CON.txt": "_CON.txt", "x.txt. ": "x.txt", ".ssh": "ssh",
		"a\u202Egpj.exe": "agpj.exe", "a\x00b": "a_b", "正常 名称.docx": "正常 名称.docx",
	} {
		if got := safeName(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
	if n := safeName(strings.Repeat("长", 300) + ".pdf"); len(n) > 210 || !strings.HasSuffix(n, ".pdf") {
		t.Error(len(n), n)
	}
	for _, bad := range []string{"javascript:alert(1)", "file:///etc/passwd", "ms-settings:", "http:", "//x", ""} {
		if _, err := webAddress(bad); err == nil {
			t.Error(bad)
		}
	}
}

func TestClean(t *testing.T) {
	none := func(string) string { return "" }
	for in, keep := range map[string]string{
		`<script>alert(1)</script><p>ok</p>`:                                                   "ok",
		`<img src=x onerror=alert(1)><b onclick="x()">ok</b>`:                                  "<b>ok</b>",
		`<a href="javascript:alert(1)">ok</a>`:                                                 "ok",
		`<a href=" java&#10;script:alert(1)">ok</a>`:                                           "ok",
		`<form action="https://x"><input name=a><button>b</button></form>ok`:                   "ok",
		`<iframe src="https://x"></iframe><object data=x></object><embed src=x>ok`:             "ok",
		`<style>*{position:fixed}</style><link rel=stylesheet href=x>ok`:                       "ok",
		`<div style="position:fixed;top:0;left:0;z-index:99;width:100%">ok</div>`:              "width",
		`<div style="background:url(https://x/a.png)">ok</div>`:                                "ok",
		`<div style="background-image:url('https://x/a.png');color:red">ok</div>`:              "color",
		`<div style="width:expression(alert(1));font-family:url(https://x)">ok</div>`:          "ok",
		`<div style="color:\75rl(https://x)">ok</div>`:                                         "ok",
		`<svg onload=alert(1)><image href="https://x"/></svg><math><mi xlink:href=x></math>ok`: "ok",
		`<img srcset="https://x/a.png 1x" src="https://x/b.png">ok`:                            "ok",
		`<video poster="https://x/a.png" src="https://x/v"></video>ok`:                         "ok",
		`<table background="https://x/a.png"><tr><td>ok</td></tr></table>`:                     "<td>ok</td>",
		`<meta http-equiv=refresh content="0;url=https://x"><base href="https://x">ok`:         "ok",
		`<img src="data:text/html;base64,PHNjcmlwdD4=">ok`:                                     "ok",
		`<img src="data:image/svg+xml;base64,PHN2Zz4=">ok`:                                     "ok",
	} {
		out, _ := clean(in, false, none)
		low := strings.ToLower(out)
		if !strings.Contains(out, keep) || !strings.Contains(out, "ok") {
			t.Errorf("%s\n lost its text: %s", in, out)
		}
		for _, bad := range []string{"script", "alert", "onerror", "onclick", "onload", "<form", "<input", "<iframe", "<object", "<embed", "<style", "<link", "position", "z-index",
			"url(", "https://x", "expression", "<svg", "<math", "srcset", "poster", "background=", "<meta", "<base", "text/html", "svg+xml", `\75`} {
			if strings.Contains(low, bad) {
				t.Errorf("%s\n kept %s: %s", in, bad, out)
			}
		}
	}
	out, remote := clean(`<a href="https://x.example/?a=1&amp;b=2">x</a><a href="mailto:a@b.c">m</a>`, false, none)
	if remote || !strings.Contains(out, `href="https://x.example/?a=1&amp;b=2"`) || !strings.Contains(out, `href="mailto:a@b.c"`) {
		t.Error(out, remote)
	}
}

func (r *rig) parse(raw string) (*mail.Message, string, map[string]string) {
	r.t.Helper()
	m, err := mail.ReadMessage(strings.NewReader(raw))
	if err != nil {
		r.t.Fatal(err)
	}
	kind, p, _ := mime.ParseMediaType(m.Header.Get("Content-Type"))
	text, files := "", map[string]string{}
	if kind != "multipart/mixed" {
		b, _ := io.ReadAll(m.Body)
		return m, string(decodeBody(m.Header.Get("Content-Transfer-Encoding"), b)), files
	}
	mr := multipart.NewReader(m.Body, p["boundary"])
	for {
		x, err := mr.NextRawPart()
		if err != nil {
			break
		}
		b, _ := io.ReadAll(x)
		s := string(decodeBody(x.Header.Get("Content-Transfer-Encoding"), b))
		if x.FileName() != "" {
			files[x.FileName()] = s
		} else {
			text = s
		}
	}
	return m, text, files
}

func TestSending(t *testing.T) {
	r := newRig(t, nil)
	uid := r.mail.Add("INBOX", rich())
	id := r.add()
	up := r.good("upload", obj{"name": "说明 1.txt", "data": b64("part one, ")})["id"]
	r.good("upload", obj{"id": up, "data": b64("part two")})
	long := strings.Repeat("很长的主题", 40)
	l := obj{"account": id, "to": "王五 <wang@example.org>；b@example.org", "cc": "c@example.org", "bcc": "secret@example.org, b@example.org", "subject": long,
		"text": "你好\n.\n再见", "inReplyTo": "<q@example.org>", "references": "<p@example.org> <bad\r\nX: y>", "uploads": []any{up},
		"keep": []obj{{"folder": "INBOX", "uid": uid, "part": "2"}}, "answer": obj{"folder": "INBOX", "uid": uid}}
	if x := r.good("send", l); x["note"] != "" {
		t.Fatal(x)
	}
	s := r.mail.Sent()
	if len(s) != 1 || strings.Join(s[0].To, " ") != "wang@example.org b@example.org c@example.org secret@example.org" || s[0].From != me {
		t.Fatal(s)
	}
	if strings.Contains(s[0].Raw, "secret@") || strings.Contains(strings.ToLower(s[0].Raw), "bcc:") {
		t.Fatal("tells of the hidden recipient")
	}
	for _, line := range strings.Split(s[0].Raw, "\r\n") {
		if len(line) > 200 {
			t.Fatal("long line", line)
		}
	}
	m, text, files := r.parse(s[0].Raw)
	if decodeHeader(m.Header.Get("Subject")) != long || strings.TrimRight(text, "\r\n") != "你好\r\n.\r\n再见" ||
		files["说明 1.txt"] != "part one, part two" || files["报告.pdf"] != "pdf data" {
		t.Fatal(m.Header, text, files)
	}
	if m.Header.Get("In-Reply-To") != "<q@example.org>" || m.Header.Get("References") != "<p@example.org> <q@example.org>" || m.Header.Get("X") != "" {
		t.Fatal(m.Header)
	}
	if from := people(m.Header.Get("From")); len(from) != 1 || from[0] != (Person{"张三", me}) {
		t.Fatal(from)
	}
	// One copy among the sent, with the hidden recipient.
	_, list := page1(r, id, "Sent Messages", nil)
	if len(list) != 1 || list[0]["seen"] != true {
		t.Fatal(list)
	}
	if c := r.good("message", obj{"account": id, "folder": "Sent Messages", "uid": list[0]["uid"]}); len(c["bcc"].([]any)) != 2 {
		t.Fatal(c["bcc"])
	}
	if _, in := page1(r, id, "INBOX", nil); in[0]["answered"] != true {
		t.Fatal("not marked as answered")
	}
	r.bad("send", l, "附件已过期") // released

	// A server that files it itself.
	r.mail.With(func() { r.mail.SavesSent = true })
	plainOne := obj{"account": id, "to": "a@example.org", "subject": "x", "text": "x"}
	r.good("send", plainOne)
	if n := r.mail.Count("Sent Messages"); n != 2 {
		t.Fatal(n)
	}
	for in, want := range map[string]string{"": "请填写收件人", "a@example.org, wrong": "地址无效：wrong", "nobody@example.org": "不接受收件人 nobody@example.org"} {
		plainOne["to"] = in
		r.bad("send", plainOne, want)
	}
	plainOne["to"] = "a@example.org"
	r.mail.With(func() { r.mail.DropAfter = true })
	r.bad("send", plainOne, "可能已经发出")
	if n := len(r.mail.Sent()); n != 3 {
		t.Fatal("sent again", n)
	}
	id2 := r.good("upload", obj{"name": "big", "data": b64(strings.Repeat("x", 3<<20))})["id"]
	for range 7 {
		r.good("upload", obj{"id": id2, "data": b64(strings.Repeat("x", 3<<20))})
	}
	r.bad("upload", obj{"id": id2, "data": b64(strings.Repeat("x", 3<<20))}, "25 MB")
}

func TestDrafts(t *testing.T) {
	r := newRig(t, nil)
	id := r.add()
	up := r.good("upload", obj{"name": "a.txt", "data": b64("file")})["id"]
	l := obj{"account": id, "to": "a@example.org", "bcc": "h@example.org", "subject": "草稿", "text": "一", "uploads": []any{up}}
	d := r.good("draft", l)["draft"].(obj)
	m := r.good("message", obj{"account": id, "folder": d["folder"], "uid": d["uid"]})
	if m["subject"] != "草稿" || strings.TrimSpace(m["text"].(string)) != "一" || len(m["bcc"].([]any)) != 1 || len(m["attachments"].([]any)) != 1 {
		t.Fatal(m)
	}
	l["uploads"], l["text"] = nil, "二"
	l["draft"], l["keep"] = d, []obj{{"folder": d["folder"], "uid": d["uid"], "part": m["attachments"].([]any)[0].(obj)["part"]}}
	d2 := r.good("draft", l)["draft"].(obj)
	if r.mail.Count("Drafts") != 1 || d2["uid"] == d["uid"] {
		t.Fatal("old draft left", d2)
	}
	l["draft"], l["keep"] = d2, []obj{{"folder": d2["folder"], "uid": d2["uid"], "part": "2"}}
	r.good("send", l)
	if _, _, files := r.parse(r.mail.Sent()[0].Raw); r.mail.Count("Drafts") != 0 || files["a.txt"] != "file" {
		t.Fatal(files)
	}
}

func TestNotices(t *testing.T) {
	r := newRig(t, nil)
	r.mail.Add("INBOX", simple("old", "x"))
	id := r.add()
	time.Sleep(500 * time.Millisecond)
	if n := r.told(); len(n) != 0 {
		t.Fatal("told of old mail", n)
	}
	expect := func(want ...string) {
		t.Helper()
		eventually(t, fmt.Sprint(want), func() bool { return len(r.told()) >= len(want) })
		time.Sleep(400 * time.Millisecond)
		if got := r.told(); fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatal(got, want)
		}
	}
	before := r.status(id)["changes"].(float64)
	r.mail.Add("INBOX", simple("one", "x"))
	expect("Ann|one")
	if r.status(id)["changes"].(float64) <= before {
		t.Fatal("the view is not told")
	}
	r.mail.Add("INBOX", simple("read elsewhere", "x"), imap.FlagSeen)
	r.mail.Cut()
	expect("Ann|one")
	r.ready(id)
	// While the program is not running.
	r.stop()
	for i := range 3 {
		r.mail.Add("INBOX", simple(fmt.Sprint("m", i), "x"))
	}
	r.start(nil)
	expect("Ann|one", me+"|收到 3 封新邮件")
	f := r.form()
	f["id"], f["password"], f["quiet"] = id, "", true
	r.good("account/edit", f)
	r.mail.Add("INBOX", simple("silent", "x"))
	expect("Ann|one", me+"|收到 3 封新邮件")
}

func TestOutlook(t *testing.T) {
	r := newRig(t, nil)
	old, base, name := providers, microsoftBase, microsoftID
	defer func() { providers, microsoftBase, microsoftID = old, base, name }()
	r.bad("signin", obj{"email": me}, "暂时不能添加 Outlook")
	r.bad("account/add", obj{"provider": "outlook", "email": me, "password": "x"}, "微软页面")
	if r.good("state", nil)["outlook"] != false {
		t.Fatal("offered")
	}
	providers = append([]provider{}, old...)
	for i := range providers {
		if providers[i].ID == microsoft {
			providers[i].Domains = []string{"example.com"}
			providers[i].IMAP, providers[i].SMTP = Server{"localhost", r.mail.IMAP, false}, Server{"localhost", r.mail.Submit, true}
		}
	}
	microsoftBase, microsoftID = r.mail.Microsoft, "client\n"
	browser := network{}.client(true)
	extra := ""
	var code atomic.Int32
	r.open = func(address string) error {
		go func() {
			resp, err := browser.Get(address + extra)
			if err == nil {
				code.Store(int32(resp.StatusCode))
				resp.Body.Close()
			}
		}()
		return nil
	}
	finish := func(in obj) (string, string) {
		t.Helper()
		x := r.good("signin", in)
		for range 400 {
			c, out, raw := r.call("signin/status", obj{"id": x["id"]})
			if c != 200 {
				return "", string(raw)
			}
			if out["done"] == true {
				return x["account"].(string), ""
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("never done")
		return "", ""
	}
	extra = "&refuse=1"
	if _, err := finish(obj{"email": me}); !strings.Contains(err, "已取消") || len(r.store.List()) != 0 {
		t.Fatal(err)
	}
	extra = ""
	if _, err := finish(obj{"email": "else@example.com"}); !strings.Contains(err, "登录的是 else@example.com") || len(r.store.List()) != 0 {
		t.Fatal(err)
	}
	r.mail.With(func() { r.mail.Expires = 60 }) // spent at once: every connection renews
	id, err := finish(obj{"email": me})
	if err != "" {
		t.Fatal(err)
	}
	eventually(t, "the last page", func() bool { return code.Load() == 200 })
	r.ready(id)
	r.good("messages", obj{"account": id, "folder": "INBOX"})
	r.good("send", obj{"account": id, "to": "a@example.org", "text": "x"})
	n := 0
	if r.mail.With(func() { n = r.mail.Refreshes }); n < 2 {
		t.Fatal("not renewed", n)
	}
	b, _ := os.ReadFile(filepath.Join(r.data, "accounts.json"))
	if strings.Contains(string(b), "refresh") {
		t.Fatal(string(b))
	}
	r.stop()
	r.start(nil)
	r.open = func(string) error { return nil }
	r.ready(id)

	r.mail.With(func() { r.mail.Revoked = true })
	r.mail.Cut()
	eventually(t, "asks to sign in", func() bool { return r.status(id)["login"] == true })
	r.bad("folders", obj{"account": id}, "重新登录")

	// Nobody answers; a stranger's request without the state changes nothing.
	signInTime = 300 * time.Millisecond
	defer func() { signInTime = 5 * time.Minute }()
	var asked string
	r.open = func(a string) error { asked = a; return nil }
	x := r.good("signin", obj{"id": id})
	u, _ := url.Parse(asked)
	if resp, err := http.Get(u.Query().Get("redirect_uri") + "/?code=x&state=wrong"); err != nil || resp.StatusCode != 404 {
		t.Fatal(resp, err)
	}
	time.Sleep(500 * time.Millisecond)
	r.bad("signin/status", obj{"id": x["id"]}, "5 分钟")
}

func TestSlowAnswer(t *testing.T) {
	r := newRig(t, nil)
	old := answerIn
	answerIn = 10 * time.Millisecond
	defer func() { answerIn = old }()
	release := make(chan struct{})
	r.open = func(string) error { <-release; return nil }
	code, out, _ := r.call("open", obj{"url": "https://example.org/"})
	if code != 202 || out["job"] == nil {
		t.Fatal(code, out)
	}
	if code, _, _ := r.call("wait", obj{"job": out["job"]}); code != 202 {
		t.Fatal(code)
	}
	close(release)
	eventually(t, "done", func() bool { c, _, _ := r.call("wait", obj{"job": out["job"]}); return c == 200 })
	r.bad("wait", obj{"job": out["job"]}, "已过期")
}
