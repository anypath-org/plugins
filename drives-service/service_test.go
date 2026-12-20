package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	_ "github.com/rclone/rclone/cmd/serve/s3"
	"github.com/rclone/rclone/fs/rc"
	"github.com/zalando/go-keyring"
	"golang.org/x/net/http/httpproxy"
	"golang.org/x/net/webdav"
)

const token = "t0ken"
const viewKey = "0123456789abcdef0123456789abcdef"
const svc = "/svc/drives/v1/" + viewKey + "/"

func TestMain(m *testing.M) {
	keyring.MockInit()
	os.Exit(m.Run())
}

type rig struct {
	t    *testing.T
	s    *Service
	srv  *httptest.Server
	data string
}

func newRig(t *testing.T, data string, proxy *httpproxy.Config) *rig {
	write(t, filepath.Join(data, "view.key"), viewKey)
	d, err := NewDrives(NewStore(data), proxy)
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewService(d, token)
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, s: s, data: data}
	r.srv = httptest.NewServer(r.s)
	t.Cleanup(r.srv.Close)
	return r
}

func (r *rig) do(method, path, body string, header ...string) (int, string, http.Header) {
	r.t.Helper()
	req, _ := http.NewRequest(method, r.srv.URL+path, strings.NewReader(body))
	req.Header.Set("X-AnyPath-Token", token)
	req.Header.Set("X-AnyPath-Peer", "peer1")
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b), resp.Header
}

func (r *rig) want(code int, method, path, body string, header ...string) string {
	r.t.Helper()
	got, b, _ := r.do(method, path, body, header...)
	if got != code {
		r.t.Fatalf("%s %s: %d %s, want %d", method, path, got, b, code)
	}
	return b
}

// dav is a WebDAV server with the account test/testpw.
type dav struct {
	*httptest.Server
	dir  string
	hits atomic.Int64
	slow atomic.Int64 // milliseconds before a PUT is answered
	deny atomic.Bool
}

func newDav(t *testing.T) *dav {
	d := &dav{dir: t.TempDir()}
	h := &webdav.Handler{FileSystem: webdav.Dir(d.dir), LockSystem: webdav.NewMemLS()}
	d.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.hits.Add(1)
		if u, p, _ := r.BasicAuth(); u != "test" || p != "testpw" {
			w.WriteHeader(401)
			return
		}
		if r.Method == "PUT" {
			time.Sleep(time.Duration(d.slow.Load()) * time.Millisecond)
			if d.deny.Load() {
				w.WriteHeader(507)
				return
			}
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(d.Close)
	return d
}

func body(v any) string { b, _ := json.Marshal(v); return string(b) }

func (d *dav) request(name, mode string) request {
	return request{Name: name, Type: "webdav", Mode: mode, Options: map[string]string{"url": d.URL, "user": "test", "pass": "testpw"}}
}

type listed struct {
	Proxied bool    `json:"proxied"`
	Drives  []shown `json:"drives"`
}

func (r *rig) drives() listed {
	var l listed
	json.Unmarshal([]byte(r.want(200, "GET", "/local/drives", "")), &l)
	return l
}

var noProxy = &httpproxy.Config{}

// Only the view on this computer gets the key, over the local channel.
func TestOtherDevicesSeeNothing(t *testing.T) {
	r, d := newRig(t, t.TempDir(), noProxy), newDav(t)
	write(t, filepath.Join(d.dir, "a.txt"), "a")
	r.want(201, "POST", "/local/drives", body(d.request("家", "rw")))
	r.want(200, "GET", svc+"家/a.txt", "")
	for _, p := range []string{"", "家/", "家/a.txt", "x/家/a.txt", strings.Repeat("0", 32) + "/", strings.Repeat("0", 32) + "/家/a.txt", viewKey[:31] + "/家/a.txt"} {
		for _, m := range []string{"GET", "PUT", "DELETE", "POST"} {
			if b := r.want(404, m, "/svc/drives/v1/"+p, "x"); strings.Contains(b, "家") || strings.Contains(b, "网盘") {
				t.Fatal(p, b)
			}
		}
	}
	if _, err := os.Stat(filepath.Join(d.dir, "a.txt")); err != nil {
		t.Fatal(err)
	}

	// Every installation has its own key and keeps it.
	data := t.TempDir()
	key := func() string {
		d, err := NewDrives(NewStore(data), noProxy)
		if err != nil {
			t.Fatal(err)
		}
		s, err := NewService(d, token)
		if err != nil {
			t.Fatal(err)
		}
		return s.key
	}
	a := key()
	if len(a) != 32 || a == viewKey || key() != a {
		t.Fatal(a)
	}
	if fi, _ := os.Stat(filepath.Join(data, "view.key")); fi.Mode().Perm() != 0600 {
		t.Fatal(fi.Mode())
	}
	if !strings.Contains(r.want(200, "GET", "/local/drives", ""), `"key":"`+viewKey+`"`) {
		t.Fatal("the view does not get the key")
	}
}

func TestToken(t *testing.T) {
	r := newRig(t, t.TempDir(), noProxy)
	if resp, err := http.Get(r.srv.URL + svc); err != nil || resp.StatusCode != 403 {
		t.Fatal(resp, err)
	}
}

func TestAddEditRemove(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	if b := r.want(200, "GET", "/local/drives", ""); !strings.Contains(b, `"drives":[]`) {
		t.Fatal(b)
	}
	bad := d.request("网盘", "")
	bad.Options["pass"] = "wrong"
	if b := r.want(424, "POST", "/local/drives", body(bad)); !strings.Contains(b, "登录失败") {
		t.Fatal(b)
	}
	if len(r.drives().Drives) != 0 {
		t.Fatal("a drive that cannot sign in was saved")
	}
	for _, name := range []string{"", ".x", "a/b", "CON"} {
		r.want(400, "POST", "/local/drives", body(d.request(name, "ro")))
	}
	r.want(201, "POST", "/local/drives", body(d.request("网盘", "")))
	r.want(400, "POST", "/local/drives", body(d.request("网盘", "")))
	l := r.drives().Drives
	if len(l) != 1 || l[0].Mode != "ro" || l[0].Options["user"] != "test" || l[0].Options["url"] != d.URL {
		t.Fatal(l)
	}
	if b := r.want(200, "GET", "/local/drives", ""); strings.Contains(b, "pass") {
		t.Fatal("password option returned", b)
	}
	// Name and mode alone do not connect.
	before := d.hits.Load()
	r.want(200, "PUT", "/local/drives/"+l[0].ID, `{"name":"改名","mode":"rw"}`)
	if d.hits.Load() != before {
		t.Fatal("connected for a new name")
	}
	if got := r.want(200, "GET", svc, ""); !strings.Contains(got, `"name":"改名"`) || !strings.Contains(got, `"mode":"rw"`) {
		t.Fatal(got)
	}
	// An empty password keeps the saved one; the folder is verified.
	os.Mkdir(filepath.Join(d.dir, "影片"), 0755)
	os.WriteFile(filepath.Join(d.dir, "影片", "a.txt"), []byte("hi"), 0644)
	e := d.request("改名", "rw")
	e.Options["pass"] = ""
	e.Root = "/影片/"
	r.want(200, "PUT", "/local/drives/"+l[0].ID, body(e))
	if b := r.want(200, "GET", svc+"改名/", ""); !strings.Contains(b, "a.txt") {
		t.Fatal(b)
	}
	e.Root = "没有"
	id := r.drives().Drives[0].ID
	r.want(424, "PUT", "/local/drives/"+id, body(e))
	e.Root = "../x"
	r.want(400, "PUT", "/local/drives/"+id, body(e))
	if b := r.want(200, "GET", svc+"改名/", ""); !strings.Contains(b, "a.txt") {
		t.Fatal("a failed change replaced the drive", b)
	}
	r.want(200, "DELETE", "/local/drives/"+id, "")
	r.want(404, "GET", svc+"改名/", "")
	if b, _ := os.ReadFile(filepath.Join(r.data, "drives.json")); strings.Contains(string(b), id) {
		t.Fatal("account data left", string(b))
	}
	if _, err := os.Stat(filepath.Join(d.dir, "影片", "a.txt")); err != nil {
		t.Fatal("removing a drive touched its files")
	}
}

func TestRefusedOptions(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	mark := filepath.Join(t.TempDir(), "ran")
	q := d.request("x", "ro")
	q.Options["bearer_token_command"] = "touch " + mark
	q.Options["unix_socket"] = "/tmp/x"
	r.want(201, "POST", "/local/drives", body(q))
	r.want(200, "GET", svc+"x/", "")
	if _, err := os.Stat(mark); err == nil {
		t.Fatal("ran a command from an option")
	}
	for _, u := range []string{"file:///etc", "ftp://x", "http://a:b@h/", "nothing"} {
		q := d.request("y", "ro")
		q.Options["url"] = u
		r.want(400, "POST", "/local/drives", body(q))
	}
	q = d.request("y", "ro")
	q.Type = "local"
	r.want(400, "POST", "/local/drives", body(q))
}

func TestSettingsStayLocal(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	r.want(201, "POST", "/local/drives", body(d.request("网盘", "rw")))
	for _, p := range []string{"/svc/drives/local/drives", svc + "../../local/drives", svc + "local/drives"} {
		if code, b, _ := r.do("GET", p, ""); code == 200 || strings.Contains(b, "test") {
			t.Fatal(p, code, b)
		}
	}
	d.Close()
	code, b, _ := r.do("GET", svc+"网盘/", "")
	if code != 424 || strings.Contains(b, "127.0.0.1") || !strings.Contains(b, "无法连接") {
		t.Fatal(code, b)
	}
	if e := r.drives().Drives[0].Error; !strings.Contains(e, "127.0.0.1") {
		t.Fatal("this computer is not told why:", e)
	}
}

func TestBrowseAndRange(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	os.MkdirAll(filepath.Join(d.dir, "目录 1", "空"), 0755)
	os.WriteFile(filepath.Join(d.dir, "目录 1", "a#b 100%.txt"), []byte("0123456789"), 0644)
	r.want(201, "POST", "/local/drives", body(d.request("网盘", "ro")))
	var list []entry
	json.Unmarshal([]byte(r.want(200, "GET", svc+"网盘/目录 1/", "")), &list)
	if len(list) != 2 || list[0].Name != "a#b 100%.txt" || list[0].Size != 10 || list[0].Modified == 0 || !list[1].Dir {
		t.Fatal(list)
	}
	r.want(200, "GET", svc+"网盘/目录 1", "") // without the slash
	file := svc + "网盘/目录 1/a%23b%20100%25.txt"
	code, b, h := r.do("GET", file, "")
	if code != 200 || b != "0123456789" || h.Get("Content-Length") != "10" {
		t.Fatal(code, b, h)
	}
	for _, c := range []struct {
		in, out, cr string
		code        int
	}{
		{"bytes=2-4", "234", "bytes 2-4/10", 206}, {"bytes=7-", "789", "bytes 7-9/10", 206}, {"bytes=-3", "789", "bytes 7-9/10", 206},
		{"bytes=8-99", "89", "bytes 8-9/10", 206}, {"bytes=0-1,3-4", "0123456789", "", 200}, {"bytes=x", "0123456789", "", 200},
	} {
		code, b, h := r.do("GET", file, "", "Range", c.in)
		if code != c.code || b != c.out || h.Get("Content-Range") != c.cr {
			t.Fatal(c, code, b, h)
		}
	}
	if code, _, h := r.do("GET", file, "", "Range", "bytes=10-"); code != 416 || h.Get("Content-Range") != "bytes */10" {
		t.Fatal(code, h)
	}
	if code, b, _ := r.do("GET", file, "", "Range", "bytes=2-4", "If-Range", "Mon, 02 Jan 2006 15:04:05 GMT"); code != 200 || len(b) != 10 {
		t.Fatal(code, b)
	}
	if code, _, h := r.do("HEAD", file, ""); code != 200 || h.Get("Content-Length") != "10" {
		t.Fatal(code, h)
	}
	r.want(404, "GET", svc+"网盘/没有.txt", "")
	r.want(404, "GET", svc+"别的/", "")
	// Read-only refuses every change.
	for _, c := range [][2]string{{"PUT", svc + "网盘/x?offset=0&size=1"}, {"POST", svc + "网盘/x?op=mkdir"},
		{"POST", file + "?op=move&to=y"}, {"DELETE", file}} {
		r.want(403, c[0], c[1], "x")
	}
}

func put(name string, offset, size int) string {
	return fmt.Sprintf("%s网盘/%s?offset=%d&size=%d", svc, name, offset, size)
}

func TestUpload(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	r.want(201, "POST", "/local/drives", body(d.request("网盘", "rw")))
	file := filepath.Join(d.dir, "a.txt")
	r.want(200, "PUT", put("a.txt", 0, 6), "abc", "If-None-Match", "*")
	if _, err := os.Stat(file); err == nil {
		t.Fatal("a partial file reached the drive")
	}
	if b := r.want(200, "GET", svc+"网盘/a.txt?upload", ""); !strings.Contains(b, `"offset":3`) {
		t.Fatal(b)
	}
	if b := r.want(409, "PUT", put("a.txt", 5, 6), "f"); !strings.Contains(b, `"offset":3`) {
		t.Fatal(b)
	}
	// A restarted program continues the upload.
	r = newRig(t, r.data, noProxy)
	if b := r.want(201, "PUT", put("a.txt", 3, 6), "def", "If-None-Match", "*"); !strings.Contains(b, `"done":true`) {
		t.Fatal(b)
	}
	if b, _ := os.ReadFile(file); string(b) != "abcdef" {
		t.Fatal(string(b))
	}
	if l, _ := os.ReadDir(filepath.Join(r.data, "staging")); len(l) != 0 {
		t.Fatal("staged file left", l)
	}
	r.want(412, "PUT", put("a.txt", 0, 1), "x", "If-None-Match", "*")
	r.want(201, "PUT", put("a.txt", 0, 1), "x")
	if b, _ := os.ReadFile(file); string(b) != "x" {
		t.Fatal(string(b))
	}
	r.want(201, "PUT", put("空.txt", 0, 0), "")
	r.want(400, "PUT", put("a.txt", 0, 1), "xyz")
	r.want(400, "PUT", put("CON", 0, 1), "x")
	os.Mkdir(filepath.Join(d.dir, "夹"), 0755)
	r.want(409, "PUT", put("夹", 0, 1), "x")
}

func TestSlowAndFailedUpload(t *testing.T) {
	defer func(d time.Duration) { slowLimit = d }(slowLimit)
	slowLimit = 50 * time.Millisecond
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	r.want(201, "POST", "/local/drives", body(d.request("网盘", "rw")))
	wait := func(code int) string {
		for end := time.Now().Add(20 * time.Second); ; time.Sleep(50 * time.Millisecond) {
			got, b, _ := r.do("GET", svc+"网盘/a.txt?upload", "")
			if got == code {
				return b
			}
			if got != 202 || time.Now().After(end) {
				t.Fatal(got, b)
			}
		}
	}
	d.slow.Store(600)
	if b := r.want(202, "PUT", put("a.txt", 0, 3), "abc"); !strings.Contains(b, `"pending":true`) {
		t.Fatal(b)
	}
	r.want(202, "PUT", put("a.txt", 3, 3), "") // already on its way
	wait(201)
	wait(201) // a lost answer can be asked for again
	if b, _ := os.ReadFile(filepath.Join(d.dir, "a.txt")); string(b) != "abc" {
		t.Fatal(string(b))
	}
	// The drive refuses: the parts stay and can be sent again.
	d.slow.Store(0)
	d.deny.Store(true)
	slowLimit = 20 * time.Second
	if b := r.want(424, "PUT", put("a.txt", 0, 4), "wxyz"); !strings.Contains(b, `"offset":4`) || !strings.Contains(b, "空间不足") {
		t.Fatal(b)
	}
	d.deny.Store(false)
	r.want(201, "PUT", put("a.txt", 4, 4), "")
	if b, _ := os.ReadFile(filepath.Join(d.dir, "a.txt")); string(b) != "wxyz" {
		t.Fatal(string(b))
	}
}

func TestChange(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	r.want(201, "POST", "/local/drives", body(d.request("网盘", "rw")))
	at := svc + "网盘/"
	exists := func(p string) bool { _, err := os.Stat(filepath.Join(d.dir, p)); return err == nil }
	r.want(201, "POST", at+"甲?op=mkdir", "")
	r.want(412, "POST", at+"甲?op=mkdir", "")
	r.want(400, "POST", at+"a:b?op=mkdir", "")
	os.WriteFile(filepath.Join(d.dir, "甲", "1.txt"), []byte("1"), 0644)
	r.want(200, "POST", at+"甲/1.txt?op=move&to=2.txt", "")
	if !exists("2.txt") || exists("甲/1.txt") {
		t.Fatal("file not moved")
	}
	r.want(200, "POST", at+"甲?op=move&to=乙", "")
	if !exists("乙") || exists("甲") {
		t.Fatal("folder not moved")
	}
	r.want(412, "POST", at+"2.txt?op=move&to=乙", "")
	r.want(400, "POST", at+"乙?op=move&to=乙/丙", "")
	r.want(400, "POST", at+"乙?op=move&to=../x", "")
	r.want(404, "POST", at+"没有?op=move&to=y", "")
	os.WriteFile(filepath.Join(d.dir, "乙", "x"), []byte("1"), 0644)
	r.want(200, "DELETE", at+"2.txt", "")
	r.want(200, "DELETE", at+"乙", "")
	if exists("2.txt") || exists("乙") {
		t.Fatal("not deleted")
	}
	r.want(404, "DELETE", at+"乙", "")
	r.want(400, "DELETE", at, "")
}

// proxyServer sends every host to the server behind target.
func proxyServer(t *testing.T, target string) (*httptest.Server, *atomic.Int64) {
	var n atomic.Int64
	p := &httputil.ReverseProxy{Director: func(r *http.Request) { r.URL.Host = strings.TrimPrefix(target, "http://") }}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { n.Add(1); p.ServeHTTP(w, r) }))
	t.Cleanup(s.Close)
	return s, &n
}

func TestProxyPerDrive(t *testing.T) {
	d := newDav(t)
	p, n := proxyServer(t, d.URL)
	cfg := &httpproxy.Config{HTTPProxy: p.URL, HTTPSProxy: p.URL, NoProxy: "localhost,127.0.0.1,::1"}
	r := newRig(t, t.TempDir(), cfg)
	far := d.request("远", "ro")
	far.Options["url"] = "http://drive.invalid/" // only the proxy knows it
	r.want(201, "POST", "/local/drives", body(far))
	if n.Load() == 0 || !r.drives().Proxied {
		t.Fatal("not proxied")
	}
	far.Name, far.Direct = "直", true
	if b := r.want(424, "POST", "/local/drives", body(far)); !strings.Contains(b, "无法连接网盘") {
		t.Fatal(b)
	}
	before := n.Load()
	r.want(201, "POST", "/local/drives", body(d.request("本机", "ro")))
	if n.Load() != before {
		t.Fatal("loopback went through the proxy")
	}
	// The proxy is gone: an error, not a direct connection.
	p.Close()
	hits := d.hits.Load()
	r = newRig(t, r.data, cfg)
	if b := r.want(424, "GET", svc+"远/", ""); !strings.Contains(b, "代理") || d.hits.Load() != hits {
		t.Fatal(b)
	}
	// No proxy for the plugin at all.
	if newRig(t, t.TempDir(), noProxy).drives().Proxied {
		t.Fatal("claims a proxy")
	}
}

func TestProxyAddress(t *testing.T) {
	d, err := NewDrives(NewStore(t.TempDir()), &httpproxy.Config{HTTPProxy: "http://p:1", HTTPSProxy: "http://p:1", NoProxy: "nas.lan"})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		kind, key, value string
		direct           bool
		want             string
	}{
		{"pikpak", "", "", false, "http://p:1"}, {"pikpak", "", "", true, ""}, {"smb", "host", "nas", false, ""},
		{"s3", "", "", false, "http://p:1"}, {"s3", "endpoint", "http://nas.lan:9000", false, ""}, {"webdav", "url", "https://x/", false, "http://p:1"},
	} {
		if got := d.proxy(Drive{Type: c.kind, Direct: c.direct}, map[string]string{c.key: c.value}); got != c.want {
			t.Fatal(c, got)
		}
	}
}

func TestTakeProxy(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://p:1")
	t.Setenv("https_proxy", "http://p:1")
	c := takeProxy()
	if c.HTTPSProxy != "http://p:1" || os.Getenv("HTTPS_PROXY")+os.Getenv("https_proxy") != "" {
		t.Fatal(c)
	}
}

func TestS3(t *testing.T) {
	r := newRig(t, t.TempDir(), noProxy)
	dir := t.TempDir()
	os.Mkdir(filepath.Join(dir, "bucket"), 0755)
	out, err := rc.Calls.Get("serve/start").Fn(context.Background(), rc.Params{"type": "s3", "fs": dir, "addr": "127.0.0.1:0",
		"opt": `{"AuthKey":["AKTEST,SKTEST"]}`, "vfs_cache_mode": "off"})
	if err != nil {
		t.Fatal(err)
	}
	addr := out["addr"].(string)
	r.suite(request{Type: "s3", Options: map[string]string{"provider": "Other", "endpoint": "http://" + addr, "access_key_id": "AKTEST", "secret_access_key": "SKTEST"}}, "bucket")
	bad := request{Name: "坏", Type: "s3", Options: map[string]string{"provider": "Other", "endpoint": "http://" + addr, "access_key_id": "AKTEST", "secret_access_key": "no"}}
	if b := r.want(424, "POST", "/local/drives", body(bad)); !strings.Contains(b, "登录失败") && !strings.Contains(b, "拒绝") {
		t.Fatal(b)
	}
}

// DRIVES_SMB=host:port,user,password,share runs against a real server.
func TestSMB(t *testing.T) {
	v := strings.Split(os.Getenv("DRIVES_SMB"), ",")
	if len(v) != 4 {
		t.Skip("DRIVES_SMB not set")
	}
	host, port, _ := net.SplitHostPort(v[0])
	r := newRig(t, t.TempDir(), noProxy)
	r.suite(request{Type: "smb", Options: map[string]string{"host": host, "port": port, "user": v[1], "pass": v[2]}}, v[3])
	bad := request{Name: "坏", Type: "smb", Options: map[string]string{"host": host, "port": port, "user": v[1], "pass": "no"}}
	if b := r.want(424, "POST", "/local/drives", body(bad)); !strings.Contains(b, "登录失败") {
		t.Fatal(b)
	}
}

// suite goes through every operation in a bucket or share, reached both
// from above and as the starting folder.
func (r *rig) suite(q request, top string) {
	t := r.t
	t.Helper()
	q.Name, q.Mode = "上层", "rw"
	r.want(201, "POST", "/local/drives", body(q))
	if b := r.want(200, "GET", svc+"上层/", ""); !strings.Contains(b, `"name":"`+top+`","dir":true`) {
		t.Fatal(b)
	}
	for _, c := range [][2]string{{"POST", "新?op=mkdir"}, {"DELETE", top}, {"PUT", "x?offset=0&size=1"}, {"POST", top + "/x?op=move&to=y"}} {
		r.want(400, c[0], svc+"上层/"+c[1], "x")
	}
	q.Name, q.Root = "网盘", top
	r.want(201, "POST", "/local/drives", body(q))
	at := svc + "网盘/"
	r.want(201, "POST", at+"空 夹?op=mkdir", "")
	if b := r.want(200, "GET", at, ""); !strings.Contains(b, `"name":"空 夹","dir":true`) {
		t.Fatal("an empty folder is not listed", b)
	}
	r.want(412, "POST", at+"空 夹?op=mkdir", "")
	data := strings.Repeat("0123456789abcdef", 6<<16) // 6 MiB
	half := len(data) / 2
	r.want(200, "PUT", put("空 夹/大.bin", 0, len(data)), data[:half], "If-None-Match", "*")
	r.want(201, "PUT", put("空 夹/大.bin", half, len(data)), data[half:], "If-None-Match", "*")
	r.want(412, "PUT", put("空 夹/大.bin", 0, 1), "x", "If-None-Match", "*")
	if b := r.want(200, "GET", at+"空 夹/大.bin", ""); b != data {
		t.Fatal("content differs", len(b))
	}
	if b := r.want(206, "GET", at+"空 夹/大.bin", "", "Range", "bytes=16-19"); b != "0123" {
		t.Fatal(b)
	}
	r.want(404, "GET", at+"空 夹/无", "")
	r.want(200, "POST", at+"空 夹/大.bin?op=move&to=小.bin", "")
	r.want(200, "POST", at+"小.bin?op=move&to=空%20夹/小.bin", "")
	r.want(200, "POST", at+"空 夹?op=move&to=夹", "")
	if b := r.want(200, "GET", at, ""); strings.Contains(b, "空 夹") || !strings.Contains(b, `"name":"夹"`) {
		t.Fatal("folder not renamed", b)
	}
	if b := r.want(200, "GET", at+"夹/", ""); !strings.Contains(b, "小.bin") {
		t.Fatal(b)
	}
	r.downloads(data)
	r.want(200, "DELETE", at+"夹/小.bin", "")
	r.want(200, "DELETE", at+"夹", "")
	if b := r.want(200, "GET", at, ""); strings.TrimSpace(b) != "[]" {
		t.Fatal(b)
	}
}

// downloads gets 夹/小.bin of the suite with a task, from the middle on and
// then again after it was replaced.
func (r *rig) downloads(data string) {
	t := r.t
	t.Helper()
	drive, _ := r.s.drives.store.Find("网盘")
	task := Task{ID: "t", Drive: drive.ID, Dir: "夹", Local: t.TempDir(), Mirror: true}
	file := filepath.Join(task.Local, "小.bin")
	c := &check{task: task, st: loadState(stateFile(r.data, "t"))}
	ctx := context.Background()
	f, err := r.s.drives.Fs(ctx, drive.ID)
	if err != nil {
		t.Fatal(err)
	}
	items, whole, err := c.scan(ctx, f)
	if err != nil || !whole || len(items) != 1 || items[0].path != "小.bin" {
		t.Fatal(items, whole, err)
	}
	write(t, filepath.Join(task.Local, partDir, partName(items[0])), data[:1<<20+7])
	run := func(got, removed int, want string) {
		t.Helper()
		c := &check{task: task, st: c.st}
		if !c.run(ctx, r.s.drives) || c.got != got || c.removed != removed {
			t.Fatalf("%+v", c.st.Last)
		}
		if b, _ := os.ReadFile(file); string(b) != want {
			t.Fatal("content differs", len(b))
		}
	}
	run(1, 0, data)
	run(0, 0, data)
	// The same size: told apart by the time.
	time.Sleep(1100 * time.Millisecond)
	next := strings.ToUpper(data)
	r.want(201, "PUT", put("夹/小.bin", 0, len(next)), next)
	run(1, 0, next) // replaced, nothing removed or kept aside
	run(0, 0, next)
	if sum := md5Of(ctx, items[0].obj); kinds[drive.Type].container && drive.Type == "s3" && sum == "" {
		t.Fatal("S3 without MD5")
	}
	// Same size, other content: the MD5 tells where there is one.
	os.Remove(c.st.file)
	c.st = loadState(c.st.file)
	run(0, 0, next)
	if drive.Type == "s3" {
		write(t, file, data)
		c.st = loadState(filepath.Join(t.TempDir(), "none"))
		run(1, 0, next)
	}
}

func TestCommands(t *testing.T) {
	d := newDav(t)
	r := newRig(t, t.TempDir(), noProxy)
	run := func(in string, args ...string) (string, error) {
		var out bytes.Buffer
		err := command(r.s, args, strings.NewReader(in), &out)
		return out.String(), err
	}
	if _, err := run("testpw\n", "add", "--rw", "网盘", "webdav", "url="+d.URL, "user=test"); err != nil {
		t.Fatal(err)
	}
	if out, err := run("", "list"); err != nil || !strings.Contains(out, "网盘\tWebDAV\t读写") {
		t.Fatal(out, err)
	}
	if _, err := run("", "mode", "网盘", "ro"); err != nil {
		t.Fatal(err)
	}
	if out, _ := run("", "list"); !strings.Contains(out, "只读") {
		t.Fatal(out)
	}
	for _, a := range [][]string{{"add", "x"}, {"add", "x", "local"}, {"add", "x", "webdav", "pass=1", "unix_socket=1"}, {"nothing"}, {"remove", "x"}} {
		if _, err := run("\n", a...); err == nil {
			t.Fatal(a)
		}
	}
	if _, err := run("", "remove", "网盘"); err != nil {
		t.Fatal(err)
	}
}

func TestExplain(t *testing.T) {
	for text, want := range map[string]string{
		// As PikPak answers a wrong password.
		`failed to retrieve token using username/password: Error "invalid_account_or_password" (4022): verification failed`: "登录失败",
		`couldn't get captcha token: Error "captcha_required" (9)`:                                                          "人机验证",
		"something else": "网盘返回错误",
	} {
		if got := explain(fmt.Errorf("%s", text)); !strings.Contains(got, want) {
			t.Error(text, got)
		}
	}
}
