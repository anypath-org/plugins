package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const token = "t0ken"

type rig struct {
	t    *testing.T
	s    *Service
	srv  *httptest.Server
	data string
	ro   string
	rw   string
}

func newRig(t *testing.T) *rig {
	data := t.TempDir()
	r := &rig{t: t, s: NewService(data, token), data: data, ro: t.TempDir(), rw: t.TempDir()}
	if err := r.s.store.Save([]Share{{Name: "视频", Path: r.ro, Mode: "ro"}, {Name: "文档", Path: r.rw, Mode: "rw"}}); err != nil {
		t.Fatal(err)
	}
	r.srv = httptest.NewServer(r.s)
	t.Cleanup(r.srv.Close)
	return r
}

func (r *rig) do(method, path string, body io.Reader, header ...string) (int, []byte, http.Header) {
	r.t.Helper()
	req, _ := http.NewRequest(method, r.srv.URL+path, body)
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
	return resp.StatusCode, b, resp.Header
}

func (r *rig) put(path, body string, header ...string) (int, []byte) {
	code, b, _ := r.do("PUT", path, strings.NewReader(body), header...)
	return code, b
}

const files = "/svc/files/v1/"

func TestToken(t *testing.T) {
	r := newRig(t)
	resp, err := http.Get(r.srv.URL + files)
	if err != nil || resp.StatusCode != 403 {
		t.Fatalf("no token: %v %v", err, resp.StatusCode)
	}
}

func TestReadAndRange(t *testing.T) {
	r := newRig(t)
	video := bytes.Repeat([]byte("0123456789"), 150000) // 1.5 MB
	os.WriteFile(filepath.Join(r.ro, "trip.mp4"), video, 0644)
	os.Mkdir(filepath.Join(r.ro, "2025"), 0755)
	os.WriteFile(filepath.Join(r.ro, ".trip.mp4"+partSuffix), []byte("x"), 0644)
	os.MkdirAll(filepath.Join(r.ro, trashDir, "1-a"), 0700)

	code, b, _ := r.do("GET", files, nil)
	var shares []map[string]string
	json.Unmarshal(b, &shares)
	if code != 200 || len(shares) != 2 || shares[0]["name"] != "视频" || shares[0]["mode"] != "ro" || shares[1]["mode"] != "rw" {
		t.Fatalf("shares %d %s", code, b)
	}
	code, b, _ = r.do("GET", files+"视频/", nil)
	var list []entry
	json.Unmarshal(b, &list)
	if code != 200 || len(list) != 2 || list[0].Name != "2025" || !list[0].Dir || list[1].Name != "trip.mp4" || list[1].Size != int64(len(video)) {
		t.Fatalf("list %d %s", code, b)
	}
	// 按位置读取
	code, b, h := r.do("GET", files+"视频/trip.mp4", nil, "Range", "bytes=1000000-")
	if code != 206 || !bytes.Equal(b, video[1000000:]) || h.Get("Content-Range") != "bytes 1000000-1499999/1500000" {
		t.Fatalf("range %d %d %q", code, len(b), h.Get("Content-Range"))
	}
	for _, p := range []string{"视频/" + trashDir + "/", "视频/.trip.mp4" + partSuffix, "其他/", "视频/missing"} {
		if code, _, _ := r.do("GET", files+p, nil); code != 404 {
			t.Errorf("%s: %d", p, code)
		}
	}
}

func TestReadOnly(t *testing.T) {
	r := newRig(t)
	os.WriteFile(filepath.Join(r.ro, "a.txt"), []byte("keep"), 0644)
	for _, c := range []struct{ method, path string }{
		{"PUT", "视频/b.txt?offset=0&size=1"},
		{"POST", "视频/a.txt?op=move&to=c.txt"},
		{"POST", "视频/new?op=mkdir"},
		{"DELETE", "视频/a.txt"},
	} {
		if code, _, _ := r.do(c.method, files+c.path, strings.NewReader("x")); code != 403 {
			t.Errorf("%s %s: %d", c.method, c.path, code)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(r.ro, "a.txt")); string(b) != "keep" {
		t.Fatal("read-only file changed")
	}
	entries, _ := os.ReadDir(r.ro)
	if len(entries) != 1 {
		t.Fatalf("read-only share changed: %v", entries)
	}
}

func TestResumeUpload(t *testing.T) {
	r := newRig(t)
	body := strings.Repeat("x", 3000)
	target := filepath.Join(r.rw, "big.bin")
	code, b := r.put(files+"文档/big.bin?offset=0&size=3000", body[:1000])
	if code != 200 || !strings.Contains(string(b), `"offset":1000`) {
		t.Fatalf("first part %d %s", code, b)
	}
	// The target never holds a partial file and listing hides the part.
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("partial target visible")
	}
	_, b, _ = r.do("GET", files+"文档/", nil)
	if string(b) != "[]\n" {
		t.Fatalf("listing shows the part: %s", b)
	}
	// After a break: ask how far it got, continue from there.
	_, b, _ = r.do("GET", files+"文档/big.bin?upload", nil)
	if !strings.Contains(string(b), `"offset":1000`) {
		t.Fatalf("upload state %s", b)
	}
	if code, b := r.put(files+"文档/big.bin?offset=2000&size=3000", body[2000:]); code != 409 || !strings.Contains(string(b), `"offset":1000`) {
		t.Fatalf("gap accepted: %d %s", code, b)
	}
	if code, b := r.put(files+"文档/big.bin?offset=1000&size=3000", body[1000:]); code != 201 || !strings.Contains(string(b), `"done":true`) {
		t.Fatalf("last part %d %s", code, b)
	}
	if got, _ := os.ReadFile(target); string(got) != body {
		t.Fatalf("target %d bytes", len(got))
	}
	if entries, _ := os.ReadDir(r.rw); len(entries) != 1 {
		t.Fatalf("leftovers %v", entries)
	}
	if code, _ := r.put(files+"文档/over.bin?offset=0&size=2", "xyz"); code != 400 {
		t.Fatalf("over size: %d", code)
	}
	if code, _ := r.put(files+"文档/empty.txt?offset=0&size=0", ""); code != 201 {
		t.Fatalf("empty file: %d", code)
	}
	if code, _ := r.put(files+"文档/missing/a.txt?offset=0&size=1", "x"); code != 404 {
		t.Fatalf("missing folder: %d", code)
	}
}

func TestNoOverwrite(t *testing.T) {
	r := newRig(t)
	os.WriteFile(filepath.Join(r.rw, "a.txt"), []byte("old"), 0644)
	if code, _ := r.put(files+"文档/a.txt?offset=0&size=3", "new", "If-None-Match", "*"); code != 412 {
		t.Fatalf("overwrite with If-None-Match: %d", code)
	}
	if b, _ := os.ReadFile(filepath.Join(r.rw, "a.txt")); string(b) != "old" {
		t.Fatal("original changed")
	}
}

func TestOverwriteAndRestore(t *testing.T) {
	r := newRig(t)
	os.WriteFile(filepath.Join(r.rw, "a.txt"), []byte("old"), 0644)
	// 覆盖上传: the old file goes to the trash.
	if code, _ := r.put(files+"文档/a.txt?offset=0&size=3", "new"); code != 201 {
		t.Fatalf("overwrite: %d", code)
	}
	if b, _ := os.ReadFile(filepath.Join(r.rw, "a.txt")); string(b) != "new" {
		t.Fatal("not replaced")
	}
	items := r.s.Trash()
	if len(items) != 1 || items[0].Path != "a.txt" || items[0].From != "peer1" || items[0].Share != "文档" {
		t.Fatalf("trash %+v", items)
	}
	// Restoring onto an existing file is refused.
	if err := r.s.Restore(items[0].ID); err != errTaken {
		t.Fatalf("restore over file: %v", err)
	}
	// 还原误删
	os.MkdirAll(filepath.Join(r.rw, "d", "e"), 0755)
	os.WriteFile(filepath.Join(r.rw, "d", "e", "b.txt"), []byte("内容"), 0644)
	if code, _, _ := r.do("DELETE", files+"文档/d", nil); code != 200 {
		t.Fatalf("delete: %d", code)
	}
	if _, err := os.Stat(filepath.Join(r.rw, "d")); !os.IsNotExist(err) {
		t.Fatal("folder still there")
	}
	var id string
	for _, it := range r.s.Trash() {
		if it.Path == "d" && it.Dir {
			id = it.ID
		}
	}
	// Restoring happens only on this machine, through /local/.
	code, b, _ := r.do("POST", "/local/trash/restore", strings.NewReader(`{"id":"`+id+`"}`))
	if code != 200 {
		t.Fatalf("restore: %d %s", code, b)
	}
	if b, _ := os.ReadFile(filepath.Join(r.rw, "d", "e", "b.txt")); string(b) != "内容" {
		t.Fatal("restored content")
	}
	if len(r.s.Trash()) != 1 {
		t.Fatal("restored entry left in trash")
	}
	if code, _, _ := r.do("POST", "/local/trash/restore", strings.NewReader(`{"id":"文档/../x"}`)); code != 404 {
		t.Fatalf("bad id: %d", code)
	}
}

func TestMkdirMove(t *testing.T) {
	r := newRig(t)
	if code, _, _ := r.do("POST", files+"文档/新建?op=mkdir", nil); code != 201 {
		t.Fatalf("mkdir: %d", code)
	}
	if code, _, _ := r.do("POST", files+"文档/新建?op=mkdir", nil); code != 412 {
		t.Fatalf("mkdir twice: %d", code)
	}
	os.WriteFile(filepath.Join(r.rw, "a.txt"), []byte("a"), 0644)
	os.WriteFile(filepath.Join(r.rw, "b.txt"), []byte("b"), 0644)
	if code, _, _ := r.do("POST", files+"文档/a.txt?op=move&to=b.txt", nil); code != 412 {
		t.Fatalf("move onto existing: %d", code)
	}
	if code, _, _ := r.do("POST", files+"文档/a.txt?op=move&to=新建/c.txt", nil); code != 200 {
		t.Fatalf("move: %d", code)
	}
	if b, _ := os.ReadFile(filepath.Join(r.rw, "新建", "c.txt")); string(b) != "a" {
		t.Fatal("moved content")
	}
	if code, _, _ := r.do("POST", files+"文档/新建?op=move&to=新建/x", nil); code != 400 {
		t.Fatalf("move into itself: %d", code)
	}
	if code, _, _ := r.do("POST", files+"文档/b.txt?op=move&to=../../escape.txt", nil); code != 403 {
		t.Fatalf("move outside: %d", code)
	}
}

func TestPathSafety(t *testing.T) {
	r := newRig(t)
	outside := t.TempDir()
	os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0644)
	os.Symlink(outside, filepath.Join(r.rw, "link"))
	os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(r.rw, "secret.txt"))
	// 越界路径: sent raw so the client does not clean the path.
	for _, p := range []string{"文档/../视频/x", "文档/link/secret.txt", "文档/secret.txt", "文档/%2e%2e/%2e%2e/etc/passwd"} {
		code, b := rawGet(t, r, files+p)
		if code != 403 {
			t.Errorf("%s: %d %s", p, code, b)
		}
		if strings.Contains(string(b), "secret") && !strings.Contains(string(b), "secret.txt") {
			t.Errorf("%s leaked %s", p, b)
		}
	}
	if code, _ := r.put(files+"文档/link/new.txt?offset=0&size=1", "x"); code != 403 {
		t.Fatalf("write through link: %d", code)
	}
	if _, err := os.Stat(filepath.Join(outside, "new.txt")); err == nil {
		t.Fatal("wrote outside the share")
	}
	_, b, _ := r.do("GET", files+"文档/", nil)
	if strings.Contains(string(b), "link") || strings.Contains(string(b), "secret") {
		t.Fatalf("listing shows links outside: %s", b)
	}
	// 无效文件名
	for _, name := range []string{"CON", "con.txt", "a:b", "a*", "末尾.", "末尾 ", "a%3Fb", "Lpt1"} {
		if code, b := r.put(files+"文档/"+name+"?offset=0&size=1", "x"); code != 400 || !strings.Contains(string(b), "文件名无效") {
			t.Errorf("%q: %d %s", name, code, b)
		}
	}
	if code, b, _ := r.do("POST", files+"文档/NUL?op=mkdir", nil); code != 400 {
		t.Errorf("mkdir NUL: %d %s", code, b)
	}
}

// rawGet sends a request line without client-side path cleaning.
func rawGet(t *testing.T, r *rig, path string) (int, []byte) {
	req, _ := http.NewRequest("GET", r.srv.URL+"/", nil)
	req.URL.Opaque = path
	req.Header.Set("X-AnyPath-Token", token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

func TestSharesOnlyLocally(t *testing.T) {
	r := newRig(t)
	before, _ := os.ReadFile(filepath.Join(r.data, "shares.json"))
	// 远程修改共享: the service has no way to change shares.
	for _, c := range []struct{ method, path string }{
		{"PUT", files},
		{"POST", files + "?op=share"},
		{"PUT", "/svc/files/shares"},
		{"PUT", "/svc/files/v1/../../local/shares"},
	} {
		code, _, _ := r.do(c.method, c.path, strings.NewReader(`[{"name":"根","path":"/","mode":"rw"}]`))
		if code < 400 {
			t.Errorf("%s %s: %d", c.method, c.path, code)
		}
	}
	if after, _ := os.ReadFile(filepath.Join(r.data, "shares.json")); !bytes.Equal(before, after) {
		t.Fatal("shares changed remotely")
	}
	// The settings view on this machine can.
	code, b, _ := r.do("PUT", "/local/shares", strings.NewReader(`[{"name":"文档","path":`+quote(r.rw)+`,"mode":"ro"}]`))
	if code != 200 || !strings.Contains(string(b), `"mode":"ro"`) {
		t.Fatalf("local save %d %s", code, b)
	}
	if code, _, _ := r.do("PUT", "/local/shares", strings.NewReader(`[{"name":"x","path":"relative","mode":"rw"}]`)); code != 400 {
		t.Fatalf("relative path saved: %d", code)
	}
	// 停止最后一个共享：返回空数组而不是 null，设置页要读它的 length。
	if code, b, _ := r.do("PUT", "/local/shares", strings.NewReader(`[]`)); code != 200 || strings.TrimSpace(string(b)) != "[]" {
		t.Fatalf("remove last share %d %s", code, b)
	}
}

// 服务器设置共享
func TestCommand(t *testing.T) {
	r := newRig(t)
	dir := t.TempDir()
	var out bytes.Buffer
	if err := command(r.s, []string{"share", "add", "--rw", "备份", dir}, &out); err != nil {
		t.Fatal(err)
	}
	if err := command(r.s, []string{"share", "add", "备份", dir}, &out); err == nil {
		t.Fatal("duplicate accepted")
	}
	// The running service sees it at once.
	if code, _ := r.put(files+"备份/a.txt?offset=0&size=2", "hi"); code != 201 {
		t.Fatalf("write to new share: %d", code)
	}
	out.Reset()
	command(r.s, []string{"share", "list"}, &out)
	if !strings.Contains(out.String(), "备份\t读写\t"+dir) {
		t.Fatalf("list %q", out.String())
	}
	if err := command(r.s, []string{"share", "mode", "备份", "ro"}, &out); err != nil {
		t.Fatal(err)
	}
	if code, _ := r.put(files+"备份/b.txt?offset=0&size=2", "hi"); code != 403 {
		t.Fatalf("write after read-only: %d", code)
	}
	if err := command(r.s, []string{"share", "remove", "备份"}, &out); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := r.do("GET", files+"备份/", nil); code != 404 {
		t.Fatalf("removed share: %d", code)
	}
	if err := command(r.s, []string{"share", "add", "x", "relative/none"}, &out); err == nil {
		t.Fatal("missing directory accepted")
	}
}

// 升级后
func TestImportLegacy(t *testing.T) {
	data := t.TempDir()
	movies, gone := t.TempDir(), filepath.Join(t.TempDir(), "gone")
	legacy := filepath.Join(t.TempDir(), "shares.json")
	os.WriteFile(legacy, []byte(`[{"name":"电影","path":`+quote(movies)+`},{"name":"旧","path":`+quote(gone)+`}]`), 0600)
	s := NewService(data, token)
	if err := s.store.ImportLegacy(legacy); err != nil {
		t.Fatal(err)
	}
	list := s.store.List()
	if len(list) != 1 || list[0].Name != "电影" || list[0].Mode != "ro" || list[0].Path != movies {
		t.Fatalf("imported %+v", list)
	}
	if _, err := os.Stat(legacy + ".imported"); err != nil {
		t.Fatal("legacy list kept in place")
	}
	// Once only, and existing names win.
	if err := s.store.ImportLegacy(legacy); err != nil || len(s.store.List()) != 1 {
		t.Fatal("imported twice")
	}
}

func TestClean(t *testing.T) {
	r := newRig(t)
	now := time.Now()
	r.s.now = func() time.Time { return now.Add(-31 * 24 * time.Hour) }
	os.WriteFile(filepath.Join(r.rw, "old.txt"), []byte("x"), 0644)
	r.do("DELETE", files+"文档/old.txt", nil)
	r.put(files+"文档/stale.bin?offset=0&size=10", "abc")
	r.s.now = func() time.Time { return now }
	os.WriteFile(filepath.Join(r.rw, "new.txt"), []byte("x"), 0644)
	r.do("DELETE", files+"文档/new.txt", nil)
	r.put(files+"文档/fresh.bin?offset=0&size=10", "abc")
	r.s.Clean()
	items := r.s.Trash()
	if len(items) != 1 || items[0].Path != "new.txt" {
		t.Fatalf("trash after clean %+v", items)
	}
	if _, err := os.Stat(filepath.Join(r.rw, ".stale.bin"+partSuffix)); !os.IsNotExist(err) {
		t.Fatal("stale upload kept")
	}
	if _, err := os.Stat(filepath.Join(r.rw, ".fresh.bin"+partSuffix)); err != nil {
		t.Fatal("fresh upload removed")
	}
}

// quote makes a JSON string; Windows paths hold backslashes.
func quote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
