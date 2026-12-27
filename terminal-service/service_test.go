package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	graceTime = 500 * time.Millisecond
	readWait, watchTime, lookEvery = 300*time.Millisecond, 700*time.Millisecond, 50*time.Millisecond
	os.Setenv("SHELL", "/bin/bash")
	os.Exit(m.Run())
}

type obj = map[string]any

type rig struct {
	*Service
	t       *testing.T
	data    string
	nmu     sync.Mutex
	notices []string
	english []string
}

func newRig(t *testing.T, env ...string) *rig {
	r := &rig{t: t, data: t.TempDir()}
	r.Service = NewService(r.data, "tok", with(os.Environ(), append(env, "ANYPATH_TOKEN=tok", "ANYPATH_DATA=x")...), func(_ string, title, body bilingual) {
		r.nmu.Lock()
		defer r.nmu.Unlock()
		r.notices = append(r.notices, title.zh+"|"+body.zh)
		r.english = append(r.english, title.en+"|"+body.en)
	})
	t.Cleanup(r.Stop)
	return r
}

func (r *rig) told() string {
	r.nmu.Lock()
	defer r.nmu.Unlock()
	return strings.Join(r.notices, "\n")
}

func (r *rig) call(name string, in any) (int, []byte) {
	b, _ := json.Marshal(in)
	q := httptest.NewRequest("POST", "/local/"+name, bytes.NewReader(b))
	if in == nil {
		q = httptest.NewRequest("GET", "/local/"+name, nil)
	}
	q.Header.Set("X-AnyPath-Token", "tok")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, q)
	return w.Code, w.Body.Bytes()
}

func (r *rig) good(name string, in any) obj {
	r.t.Helper()
	code, b := r.call(name, in)
	if code != 200 {
		r.t.Fatalf("%s: %d %s", name, code, b)
	}
	var out obj
	json.Unmarshal(b, &out)
	return out
}

func (r *rig) bad(name string, in any, want string) {
	r.t.Helper()
	if code, b := r.call(name, in); code == 200 || !strings.Contains(string(b), want) {
		r.t.Fatalf("%s: %d %s, want %q", name, code, b, want)
	}
}

// screen reads a session as a view does.
type screen struct {
	r    *rig
	id   string
	at   int64
	text string
	over bool
	code int
	asks bool // answers where the cursor is, for shells that wait for it
}

func (r *rig) open(in obj) *screen {
	r.t.Helper()
	if in["cols"] == nil {
		in["cols"], in["rows"] = 200, 40
	}
	return &screen{r: r, id: r.good("open", in)["id"].(string)}
}

func (s *screen) read() {
	s.r.t.Helper()
	var x reading
	_, b := s.r.call("read", obj{"id": s.id, "at": s.at})
	if json.Unmarshal(b, &x) != nil {
		s.r.t.Fatal(string(b))
	}
	if x.Reset {
		s.text = ""
	}
	s.text += x.Text
	if s.asks && strings.Contains(x.Text, "\x1b[6n") {
		s.r.call("input", obj{"id": s.id, "data": "\x1b[1;1R"})
	}
	s.at, s.over, s.code = x.Next, x.Over, x.Code
}

func (s *screen) until(want string) {
	s.r.t.Helper()
	for end := time.Now().Add(20 * time.Second); !strings.Contains(s.text, want); {
		if s.over || time.Now().After(end) {
			s.r.t.Fatalf("no %q in %q", want, s.text[max(0, len(s.text)-2000):])
		}
		s.read()
	}
}

func (s *screen) end() {
	s.r.t.Helper()
	for end := time.Now().Add(20 * time.Second); !s.over; s.read() {
		if time.Now().After(end) {
			s.r.t.Fatal("does not end")
		}
	}
}

func (s *screen) say(text string) { s.r.t.Helper(); s.r.good("input", obj{"id": s.id, "data": text}) }

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatal("never: " + what)
}

var onWindows = runtime.GOOS == "windows"

// main shell of the system, in which echo joins no quotes.
func basic() obj {
	if onWindows {
		return obj{"shell": "cmd"}
	}
	return obj{}
}

func TestSession(t *testing.T) {
	r := newRig(t)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/local/state", nil))
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
	s := r.open(basic())
	s.say("echo one-$((40+2))-%OS%-中文\r")
	if onWindows {
		s.until("one-$((40+2))-Windows_NT-中文")
	} else {
		s.until("one-42-%OS%-中文")
	}
	r.good("resize", obj{"id": s.id, "cols": 91, "rows": 33})
	if onWindows {
		s.say("mode con\r")
	} else {
		s.say("stty size\r")
	}
	s.until("91")
	s.until("33")

	// A view that comes back gets it all again.
	again := &screen{r: r, id: s.id}
	again.until("one-")
	if n := len(r.good("state", nil)["sessions"].([]any)); n != 1 {
		t.Fatal(n)
	}
	r.good("rename", obj{"id": s.id, "name": " 构建 "})
	if x := r.good("state", nil)["sessions"].([]any)[0].(obj); x["name"] != "构建" {
		t.Fatal(x)
	}
	s.say("exit 3\r")
	s.end()
	if s.code != 3 {
		t.Fatal(s.code)
	}
	r.bad("input", obj{"id": s.id, "data": "x"}, "已结束")
	r.good("close", obj{"id": s.id})
	r.good("close", obj{"id": s.id})
	r.bad("read", obj{"id": s.id}, "已关闭")
	r.bad("open", obj{"shell": "nothing"}, "找不到")
	r.bad("open", obj{"dir": filepath.Join(r.data, "none")}, "目录不存在")
}

func TestShells(t *testing.T) {
	r := newRig(t)
	for _, sh := range r.shells {
		t.Log(sh.ID, sh.path)
		if sh.opaque {
			continue
		}
		s := r.open(obj{"shell": sh.ID, "dir": r.data, "command": "echo ready-from-shell"})
		s.asks = true
		s.until("ready-from-shell\r\n")
		s.say("exit\r")
		s.end()
	}
}

// Everything typed arrives once and in order, also a large paste.
func TestInput(t *testing.T) {
	if onWindows {
		t.Skip("cat")
	}
	r := newRig(t)
	s := r.open(obj{"dir": r.data})
	s.say("stty raw -echo; head -c 3000000 > got; stty sane; echo do''ne\r")
	time.Sleep(300 * time.Millisecond)
	var want strings.Builder
	for i := 0; want.Len() < 3000000; i++ {
		p := fmt.Sprintf("%d,", i)
		if i%1000 == 0 {
			p += strings.Repeat("粘", 7000)
		}
		p = p[:min(len(p), 3000000-want.Len())]
		want.WriteString(p)
		if !strings.HasSuffix(p, ",") && !strings.HasSuffix(p, "粘") {
			p = strings.ToValidUTF8(p, "???")
		}
		s.say(p)
	}
	s.until("done")
	got, _ := os.ReadFile(filepath.Join(r.data, "got"))
	if n := min(len(got), 2999000); n < 2999000 || string(got[:n]) != want.String()[:n] {
		t.Fatal("input changed", len(got))
	}
}

// A view that reads loses nothing; without one the latest output is kept.
func TestOutput(t *testing.T) {
	r := newRig(t)
	lines, make := 400000, "seq -f 'line %.0f' 1 400000\r"
	if onWindows {
		lines, make = 20000, "for /L %i in (1,1,20000) do @echo line %i\r"
	}
	last := fmt.Sprintf("line %d", lines)
	s := r.open(basic())
	s.say(make)
	s.until(last)
	if !onWindows { // the pseudoconsole redraws, and need not repeat each line
		for _, n := range []int{1, 2, 77777, 399999} {
			if !strings.Contains(s.text, fmt.Sprintf("line %d\r\n", n)) {
				t.Fatal("lost line", n)
			}
		}
	}
	back := &screen{r: r, id: s.id}
	back.until(last)
	if len(back.text) > keepLimit+keepSlack+1<<10 {
		t.Fatal(len(back.text))
	}
	if !onWindows && !strings.HasPrefix(strings.TrimPrefix(back.text, "\x1b[?1034h"), "line ") {
		t.Fatalf("starts in the middle: %q", back.text[:40])
	}
}

func TestRecord(t *testing.T) {
	var r record
	r.add([]byte("\x1b[?1049h\x1b[?1h\x1b[?25l\x1b[?2004;1006h\x1b[?2004l\x1b="))
	for i := 0; r.start == 0; i++ {
		r.add([]byte(fmt.Sprintf("\x1b[31m第 %d 行\x1b[0m\r\n", i)))
	}
	text, next, reset := r.chunk(0, false)
	if !reset || !strings.HasPrefix(text, "\x1b[?1049h\x1b[?1006h\x1b[?25l\x1b[?1h\x1b=\x1b[31m第 ") {
		t.Fatalf("%v %q", reset, text[:80])
	}
	if next != r.start+chunkLimit && next < r.start+chunkLimit-3 {
		t.Fatal(next, r.start)
	}
	// Chunks put together are the whole, whatever they cut through.
	var all strings.Builder
	for at := r.start; at < r.end(); {
		x, n, again := r.chunk(at, false)
		if again || n == at {
			t.Fatal("stuck", at)
		}
		all.WriteString(x)
		at = n
	}
	if all.String() != string(r.data) {
		t.Fatal("chunks differ")
	}
	// Half a character waits for the other half, unless none will come.
	r = record{}
	r.add([]byte("a\xe4\xb8"))
	if x, n, _ := r.chunk(0, false); x != "a" || n != 1 {
		t.Fatalf("%q %d", x, n)
	}
	if _, n, _ := r.chunk(0, true); n != 3 {
		t.Fatal(n)
	}
	r.add([]byte("\xad"))
	if x, _, _ := r.chunk(1, false); x != "中" {
		t.Fatalf("%q", x)
	}
	for in, want := range map[string]bool{"\a": true, "\x1b]0;title\a": false, "\x1b]0;title\x1b\\\a": true, "\x1b[31\a": true, "\x1bPq\x1b[\a": true, "中文": false} {
		r = record{}
		if got := r.add([]byte(in)); got != want {
			t.Errorf("bell in %q: %v", in, got)
		}
	}
}

func TestEnvironment(t *testing.T) {
	r := newRig(t, "HTTP_PROXY=http://10.0.0.1:7890", "HTTPS_PROXY=http://10.0.0.1:7890", "http_proxy=http://10.0.0.1:7890", "NO_PROXY="+hostNoProxy)
	show := "env; echo do''ne\r"
	if onWindows {
		show = "set & echo do^ne\r"
	}
	env := func(in obj) string {
		for k, v := range basic() {
			in[k] = v
		}
		s := r.open(in)
		s.say(show)
		s.until("done\r") // cmd may set a title before the word or the line feed
		return strings.ToUpper(s.text)
	}
	plain := env(obj{})
	for _, k := range []string{"HTTP_PROXY=", "ANYPATH_TOKEN", "ANYPATH_DATA"} {
		if strings.Contains(plain, k) {
			t.Error("a shell sees", k)
		}
	}
	if !strings.Contains(plain, "TERM_PROGRAM=ANYPATH") {
		t.Error(plain)
	}
	if e := env(obj{"proxy": true}); !strings.Contains(e, "HTTPS_PROXY=HTTP://10.0.0.1:7890") {
		t.Error("client's proxy", e)
	}
	set := defaults()
	set.Proxy = "127.0.0.1:1"
	r.good("settings", obj{"settings": set})
	if e := env(obj{"proxy": true}); !strings.Contains(e, "ALL_PROXY=HTTP://127.0.0.1:1") {
		t.Error("own proxy", e)
	}
	// What the user has set stays; there is no client's proxy to use.
	p, rest := hostProxy([]string{"HTTP_PROXY=http://me:1", "A=b"})
	if p != "" || len(rest) != 2 {
		t.Error(p, rest)
	}
	n := newRig(t, "HTTP_PROXY=", "HTTPS_PROXY=", "NO_PROXY=")
	n.bad("open", obj{"proxy": true}, "还没有代理地址")
	wsl := environment([]string{"PATH=x"}, shell{opaque: true}, "http://p:1")
	if !strings.Contains(strings.Join(wsl, " "), "WSLENV=HTTP_PROXY:HTTPS_PROXY:ALL_PROXY:NO_PROXY:TERM_PROGRAM") {
		t.Error(wsl)
	}
}

func TestSettings(t *testing.T) {
	r := newRig(t)
	s := defaults()
	s.Commands = []Command{{Name: "测试", Command: "go test\r\n./...", Mode: "run", Dir: "dropped", Proxy: true}, {Command: "top", Mode: "tab", Dir: "/tmp"}}
	s.Shell, s.Proxy = r.shells[0].ID, " socks5://127.0.0.1:1080/ "
	r.good("settings", obj{"settings": s})
	r.good("layout", obj{"layout": []int{1, 2}})
	back := loadSettings(filepath.Join(r.data, "settings.json"))
	if back.Commands[0] != (Command{Name: "测试", Command: "go test\n./...", Mode: "run"}) || back.Commands[1].Dir != "/tmp" || back.Proxy != "socks5://127.0.0.1:1080" {
		t.Fatal(back)
	}
	if l := r.good("state", nil)["layout"]; fmt.Sprint(l) != "[1 2]" {
		t.Fatal(l)
	}
	for want, f := range map[string]func(*Settings){
		"配色无效": func(s *Settings) { s.Theme = strings.Repeat("x", 33) }, "代理地址无效": func(s *Settings) { s.Proxy = "nothing" }, "字号": func(s *Settings) { s.Font = 0 }, "提醒时间": func(s *Settings) { s.After = 0 },
		"命令不能为空": func(s *Settings) { s.Commands = []Command{{Mode: "run"}} }, "使用方式": func(s *Settings) { s.Commands = []Command{{Command: "x"}} },
	} {
		x := defaults()
		f(&x)
		r.bad("settings", obj{"settings": x}, want)
	}
	os.WriteFile(filepath.Join(r.data, "settings.json"), []byte("{"), 0600)
	if s := loadSettings(filepath.Join(r.data, "settings.json")); s.Font != 14 {
		t.Fatal(s)
	}
	for in, want := range map[string]string{"zh-Hans_CN\n": "zh_CN.UTF-8", "zh_CN@rg=cnzzzz": "zh_CN.UTF-8", "xx_YY": "en_US.UTF-8", "": "en_US.UTF-8", "../_x": "en_US.UTF-8"} {
		if got := macLocale(in, func(n string) bool { return n == "zh_CN.UTF-8" }); got != want {
			t.Error(in, got)
		}
	}
	opened := ""
	browse = func(a string) error { opened = a; return nil }
	defer func() { browse = openPage }()
	r.bad("url", obj{"url": "file:///etc/passwd"}, "不能打开")
	r.good("url", obj{"url": "https://example.org/a?b=c&d"})
	if opened != "https://example.org/a?b=c&d" {
		t.Fatal(opened)
	}
}

func TestNotices(t *testing.T) {
	r := newRig(t)
	set := defaults()
	set.After = 1
	r.good("settings", obj{"settings": set})
	in := basic()
	in["name"] = "构建"
	s := r.open(in)
	sleep, short, bell := "sleep 1.6; echo do''ne\r", "sleep 0.3; echo sho''rt\r", "printf '\\a'; echo ra''ng\r"
	if onWindows {
		sleep, short, bell = "ping -n 3 127.0.0.1 >nul & echo do^ne\r", "ping -n 1 127.0.0.1 >nul & echo sho^rt\r", "echo \x07\r"
	}
	s.say(short)
	s.until("short")
	time.Sleep(300 * time.Millisecond)
	if r.told() != "" {
		t.Fatal("told of a short command", r.told())
	}
	s.say(sleep)
	eventually(t, "busy", func() bool { return r.good("busy", obj{"id": s.id})["busy"] == true })
	eventually(t, "a notice", func() bool { return strings.HasPrefix(r.told(), "构建|命令已结束，用时 ") })
	r.nmu.Lock()
	if last := r.english[len(r.english)-1]; !strings.HasPrefix(last, "构建|Command finished in ") {
		t.Error(last)
	}
	r.nmu.Unlock()
	if r.good("busy", obj{"id": s.id})["busy"] != false {
		t.Fatal("still busy")
	}
	// Not while it is looked at.
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(100 * time.Millisecond):
				r.call("watching", obj{"ids": []string{s.id}})
			}
		}
	}()
	time.Sleep(200 * time.Millisecond)
	s.text = ""
	s.say(sleep)
	s.until("done")
	time.Sleep(400 * time.Millisecond)
	close(stop)
	if n := strings.Count(r.told(), "|"); n != 1 {
		t.Fatal(r.told())
	}
	time.Sleep(watchTime)
	if onWindows {
		return // the console rings itself
	}
	s.say(bell)
	eventually(t, "a bell", func() bool { return strings.Contains(r.told(), "构建|需要你看一下") })
	set.Notify = false
	r.good("settings", obj{"settings": set})
	n := r.told()
	s.text = ""
	s.say(bell)
	s.until("rang")
	time.Sleep(200 * time.Millisecond)
	if r.told() != n {
		t.Fatal("told although off")
	}
}

// Closing ends what runs, also what does not listen; a split starts where
// the other is.
func TestClosing(t *testing.T) {
	r := newRig(t)
	if onWindows {
		s := r.open(basic())
		s.say("ping -t 127.0.0.1\r")
		eventually(t, "busy", func() bool { return r.good("busy", obj{"id": s.id})["busy"] == true })
		x, _ := r.find(s.id)
		r.good("close", obj{"id": s.id})
		select {
		case <-x.done:
		case <-time.After(10 * time.Second):
			t.Fatal("still there")
		}
		return
	}
	dir := filepath.Join(r.data, "这里")
	os.Mkdir(dir, 0700)
	s := r.open(obj{})
	s.say("cd '" + dir + "' && bash -c 'trap \"\" HUP TERM; echo $$ > pid; while :; do sleep 1; done'\r")
	pid := filepath.Join(dir, "pid")
	eventually(t, "running", func() bool { b, _ := os.ReadFile(pid); return len(b) > 0 })
	two := r.open(obj{"from": s.id})
	two.say("pwd\r")
	two.until("这里\r\n")
	b, _ := os.ReadFile(pid)
	alive := func() bool { return alive(strings.TrimSpace(string(b))) }
	if !alive() {
		t.Fatal("not running")
	}
	r.good("close", obj{"id": s.id})
	eventually(t, "ended", func() bool { return !alive() })
	two.say("echo still-he''re\r")
	two.until("still-here")
}
