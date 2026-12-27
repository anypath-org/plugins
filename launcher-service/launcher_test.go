package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

const proxy = "http://127.0.0.1:7890"

func TestProxyAddress(t *testing.T) {
	s, _ := OpenStore(t.TempDir())
	for _, bad := range []string{"7890", "socks5://127.0.0.1:1080", "http://user:pw@host:1", "host:0", "a b:1"} {
		if err := s.SetProxy(bad); err == nil {
			t.Errorf("%q 应被拒绝", bad)
		}
	}
	if a, _ := s.Proxy(); a != "" {
		t.Fatalf("没有地址时应为空，得到 %q", a)
	}
	// The host's address is used until the user sets one, and comes back
	// when the user clears it.
	s.See("127.0.0.1:1")
	if a, own := s.Proxy(); a != "http://127.0.0.1:1" || own {
		t.Fatal(a, own)
	}
	if err := s.SetProxy(" 127.0.0.1:7890 "); err != nil {
		t.Fatal(err)
	}
	if a, own := s.Proxy(); a != proxy || !own {
		t.Fatal(a, own)
	}
	s.SetProxy("")
	if a, _ := s.Proxy(); a != "http://127.0.0.1:1" {
		t.Fatal(a)
	}
	// The host stopped using a proxy: nothing is left to start with.
	s.See("")
	if a, _ := s.Proxy(); a != "" {
		t.Fatal(a)
	}
}

func TestStoreApps(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "app.exe")
	os.WriteFile(exe, nil, 0600)
	s, _ := OpenStore(dir)
	for _, bad := range []App{
		{Name: "", Kind: "app", Path: exe, Env: true},
		{Name: "a", Kind: "app", Path: filepath.Join(dir, "missing"), Env: true},
		{Name: "a", Kind: "app", Path: "relative.exe", Env: true},
		{Name: "a", Kind: "app", Path: exe},
		{Name: "a", Kind: "other"},
		{Name: "a\nb", Kind: "terminal"},
	} {
		if _, err := s.Put(bad); err == nil {
			t.Errorf("%+v 应被拒绝", bad)
		}
	}
	a, err := s.Put(App{Name: " Discord ", Kind: "app", Path: exe, Flag: true, Env: true})
	if err != nil || a.ID == "" || a.Name != "Discord" {
		t.Fatal(a, err)
	}
	if _, err := s.Put(App{Name: "Discord", Kind: "terminal"}); err == nil {
		t.Fatal("同名应被拒绝")
	}
	term, err := s.Put(App{Name: "Codex", Kind: "terminal", Command: "codex", Path: "/ignored"})
	if err != nil || term.Path != "" || !term.Env {
		t.Fatal(term, err)
	}
	// Editing keeps the shortcut; it survives a restart.
	s.SetShortcut(a.ID, "/desktop/x.lnk")
	a.Name = "Discord 2"
	if _, err := s.Put(a); err != nil {
		t.Fatal(err)
	}
	s, err = OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := s.App(a.ID); got.Name != "Discord 2" || got.Shortcut != "/desktop/x.lnk" || !got.Flag {
		t.Fatal(got)
	}
	if err := s.Remove(term.ID); err != nil || len(s.Apps()) != 1 {
		t.Fatal(err, s.Apps())
	}
	os.WriteFile(filepath.Join(dir, "launcher.json"), []byte("{"), 0600)
	if _, err := OpenStore(dir); err == nil {
		t.Fatal("损坏的设置不应被当成空的")
	}
}

func TestSplitArgs(t *testing.T) {
	got := splitArgs(`--processStart Discord.exe  --a="b c" "" x`)
	if want := []string{"--processStart", "Discord.exe", "--a=b c", "", "x"}; !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
}

func TestProxied(t *testing.T) {
	flag := proxyFlag(proxy)
	for lines, want := range map[string]bool{
		`"C:\D\Discord.exe" ` + flag:        true,
		`"C:\D\Discord.exe" "` + flag + `"`: true,
		`"C:\D\Discord.exe"`:                false,
		`"C:\D\Discord.exe" ` + flag + "1":  false,
		`"C:\D\Discord.exe"` + "\n" + `"C:\D\Discord.exe" --type=renderer ` + flag: false,
	} {
		if got := proxied(strings.Split(lines, "\n"), flag); got != want {
			t.Errorf("%q: %v", lines, got)
		}
	}
}

func TestWindowsStart(t *testing.T) {
	// Squirrel: the flag goes through Update.exe to the real program.
	discord := App{Kind: "app", Path: `C:\Users\u\AppData\Local\Discord\Update.exe`, Args: "--processStart Discord.exe", Flag: true, Env: true}
	p := winStart(discord, proxy)
	if want := []string{"--processStart", "Discord.exe", "--process-start-args", "--proxy-server=" + proxy}; !reflect.DeepEqual(p.Args, want) || len(p.Env) != 8 {
		t.Fatal(p)
	}
	if name, dir := winImage(discord); name != "Discord.exe" || dir != `C:\Users\u\AppData\Local\Discord` {
		t.Fatal(name, dir)
	}
	discord.Args = `--processStart Discord.exe --process-start-args "--start-minimized"`
	if p := winStart(discord, proxy); p.Args[3] != "--start-minimized --proxy-server="+proxy || len(p.Args) != 4 {
		t.Fatal(p.Args)
	}
	plain := App{Kind: "app", Path: `C:\Tools\tool.exe`, Args: "-v", Env: true}
	if p := winStart(plain, proxy); !reflect.DeepEqual(p.Args, []string{"-v"}) || p.Path != plain.Path {
		t.Fatal(p)
	}
	plain.Flag, plain.Env = true, false
	if p := winStart(plain, proxy); !reflect.DeepEqual(p.Args, []string{"-v", "--proxy-server=" + proxy}) || p.Env != nil {
		t.Fatal(p)
	}
	if name, dir := winImage(plain); name != "tool.exe" || dir != `C:\Tools` {
		t.Fatal(name, dir)
	}
	term := winStart(App{Kind: "terminal", Name: "Codex & co", Command: "codex"}, proxy)
	if term.Raw != "cmd.exe /k title Codex  co & codex" || len(term.Env) != 8 {
		t.Fatal(term)
	}
}

func TestWindowsFiles(t *testing.T) {
	if got := winFileName(` a/b:c*?"<>|. `); got != "abc（代理）" {
		t.Fatal(got)
	}
	app := App{Kind: "app", Path: `C:\D\Update.exe`}
	if got := winIcon(app, func(p string) bool { return p == `C:\D\app.ico` }); got != `C:\D\app.ico` {
		t.Fatal(got)
	}
	if got := winIcon(app, func(string) bool { return false }); got != `C:\D\Update.exe,0` {
		t.Fatal(got)
	}
	// Electron next to the executable, or one directory down.
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "a", "resources"), 0700)
	os.WriteFile(filepath.Join(dir, "a", "resources", "app.asar"), nil, 0600)
	os.MkdirAll(filepath.Join(dir, "b", "app-1.0.9", "resources"), 0700)
	os.WriteFile(filepath.Join(dir, "b", "app-1.0.9", "resources", "app.asar"), nil, 0600)
	os.MkdirAll(filepath.Join(dir, "c"), 0700)
	for name, want := range map[string]bool{"a/x.exe": true, "b/Update.exe": true, "c/x.exe": false} {
		if got := winChromium(filepath.Join(dir, filepath.FromSlash(name))); got != want {
			t.Errorf("%s: %v", name, got)
		}
	}
	found := winFound([]Found{
		{Name: "Discord", Path: `C:\D\Update.exe`, Args: "--processStart Discord.exe"},
		{Name: "Discord", Path: `C:\D\Update.exe`, Args: "--processStart Discord.exe"},
		{Name: "Uninstall X", Path: `C:\X\unins000.exe`},
		{Name: "说明", Path: `C:\X\readme.txt`},
		{Name: "Discord（代理）", Path: `C:\data\bin\launcher.exe`, Args: "run abc"},
		{Name: "X", Path: `C:\X\x.exe`},
	}, func(p string) bool { return strings.Contains(p, "Update") })
	if len(found) != 2 || !found[0].Flag || found[1].Flag || found[1].Name != "X" {
		t.Fatal(found)
	}
	// -EncodedCommand takes UTF-16LE in base64.
	if got := encodePS("a中"); got != "YQAtTg==" {
		t.Fatal(got)
	}
}

func TestMac(t *testing.T) {
	app := App{ID: "ab12", Name: "Discord", Kind: "app", Path: "/Applications/Discord.app", Args: "--x", Flag: true, Env: true}
	got := macOpen(app, proxy)
	if got[0] != "-a" || got[1] != app.Path || got[2] != "--env" || got[3] != "HTTP_PROXY="+proxy ||
		!reflect.DeepEqual(got[len(got)-3:], []string{"--args", "--x", "--proxy-server=" + proxy}) {
		t.Fatal(got)
	}
	app.Flag, app.Args = false, ""
	if got := macOpen(app, proxy); got[len(got)-2] != "--env" || strings.Contains(strings.Join(got, " "), "--args") {
		t.Fatal(got)
	}
	ps := "  1 /sbin/launchd\n 77 /Applications/Discord.app/Contents/MacOS/Discord --proxy-server=" + proxy +
		"\n 78 /Applications/Discord.app/Contents/Frameworks/Discord Helper.app/Contents/MacOS/Discord Helper --type=gpu\n 79 /Applications/Discord.appx/Contents/MacOS/D\n"
	pids, lines := macMain(ps, "/Applications/Discord.app")
	if !reflect.DeepEqual(pids, []int{77}) || !proxied(lines, proxyFlag(proxy)) {
		t.Fatal(pids, lines)
	}
	script := macTerminal(App{Kind: "terminal", Command: "codex 'x'"}, proxy)
	for _, want := range []string{"export HTTPS_PROXY='" + proxy + "'\n", `-c 'codex '\''x'\'''` + "\n", "exec \"${SHELL:-/bin/zsh}\" -l\n"} {
		if !strings.Contains(script, want) {
			t.Fatalf("缺少 %q：\n%s", want, script)
		}
	}
	files := macShortcut(App{ID: "ab12", Name: "A&B"}, "/Users/u/Library/Application Support/x/bin/launcher", true)
	if !strings.Contains(files["Contents/Info.plist"], "<string>A&amp;B</string>") || !strings.Contains(files["Contents/Info.plist"], macBundleID+"ab12") ||
		!strings.Contains(files["Contents/MacOS/run"], "exec '/Users/u/Library/Application Support/x/bin/launcher' run 'ab12'\n") {
		t.Fatal(files)
	}
	if got := macFileName(".a/b:c"); got != "abc（代理）" {
		t.Fatal(got)
	}
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "Discord.app", "Contents", "Frameworks", "Electron Framework.framework"), 0700)
	os.MkdirAll(filepath.Join(dir, "Tools", "Plain.app", "Contents"), 0700)
	os.MkdirAll(filepath.Join(dir, "Tools", "Deep", "Hidden.app"), 0700)
	found := macFound([]string{dir, dir})
	if len(found) != 2 || found[0].Name != "Discord" || !found[0].Flag || found[1].Name != "Plain" || found[1].Flag {
		t.Fatal(found)
	}
}

// rig is a service on a fake system with one application added.
type rig struct {
	t   *testing.T
	s   *Service
	dir string
	exe string
}

func newRig(t *testing.T) *rig {
	dir := t.TempDir()
	s, err := NewService(dir, "secret", &fakeSystem{dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	s.quitWait = 200 * time.Millisecond
	exe := filepath.Join(dir, "electron.exe")
	os.WriteFile(exe, nil, 0600)
	return &rig{t, s, dir, exe}
}

func (r *rig) call(method, path string, body any) (int, map[string]any) {
	r.t.Helper()
	b, _ := json.Marshal(body)
	req := httptest.NewRequest(method, "/local/"+path, bytes.NewReader(b))
	req.Header.Set("X-AnyPath-Token", "secret")
	w := httptest.NewRecorder()
	r.s.ServeHTTP(w, req)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func (r *rig) log() string {
	b, _ := os.ReadFile(filepath.Join(r.dir, "fake.log"))
	os.Remove(filepath.Join(r.dir, "fake.log"))
	return string(b)
}

func (r *rig) add(a App) string {
	r.t.Helper()
	code, out := r.call("POST", "apps", a)
	if code != 200 {
		r.t.Fatal(code, out)
	}
	apps := out["apps"].([]any)
	return apps[len(apps)-1].(map[string]any)["id"].(string)
}

// A Chromium app saved without the flag is pointed out.
func TestFlagMissing(t *testing.T) {
	r := newRig(t)
	id := r.add(App{Name: "Codex", Kind: "app", Path: r.exe, Env: true})
	_, out := r.call("GET", "state", nil)
	if got := out["flagMissing"].([]any); len(got) != 1 || got[0] != id {
		t.Fatal(out["flagMissing"])
	}
	r.call("PUT", "apps/"+id, App{Name: "Codex", Kind: "app", Path: r.exe, Flag: true, Env: true})
	if _, out := r.call("GET", "state", nil); len(out["flagMissing"].([]any)) != 0 {
		t.Fatal(out["flagMissing"])
	}
}

func TestToken(t *testing.T) {
	r := newRig(t)
	req := httptest.NewRequest("GET", "/local/state", nil)
	w := httptest.NewRecorder()
	r.s.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatal(w.Code)
	}
	if code, _ := r.call("GET", "state", nil); code != 200 {
		t.Fatal(code)
	}
}

func TestLaunch(t *testing.T) {
	r := newRig(t)
	id := r.add(App{Name: "Discord", Kind: "app", Path: r.exe, Flag: true, Env: true})
	// Without an address nothing starts.
	if code, out := r.call("POST", "apps/"+id+"/launch", nil); code != 400 || !strings.Contains(out["error"].(string), "代理地址") || r.log() != "" {
		t.Fatal(code, out)
	}
	if code, out := r.call("PUT", "proxy", map[string]string{"address": "nope"}); code != 400 {
		t.Fatal(code, out)
	}
	if code, out := r.call("PUT", "proxy", map[string]string{"address": "127.0.0.1:7890"}); code != 200 || out["proxy"].(map[string]any)["own"] != proxy {
		t.Fatal(code, out)
	}
	if code, _ := r.call("POST", "apps/"+id+"/launch", nil); code != 200 {
		t.Fatal(code)
	}
	if got := r.log(); got != "start Discord "+proxy+" flag=true env=true\n" {
		t.Fatal(got)
	}

	// Running without the proxy: ask first, restart only when told to.
	running := filepath.Join(r.dir, "fake-running")
	os.WriteFile(running, []byte(r.exe+"\n"+r.exe+" --type=renderer"), 0600)
	code, out := r.call("POST", "apps/"+id+"/launch", nil)
	if code != 409 || out["running"] != true || r.log() != "" {
		t.Fatal(code, out)
	}
	if code, _ := r.call("POST", "apps/"+id+"/launch", map[string]bool{"restart": true}); code != 200 {
		t.Fatal(code)
	}
	if got := r.log(); got != "quit Discord\nstart Discord "+proxy+" flag=true env=true\n" {
		t.Fatal(got)
	}

	// Running with the current proxy: just bring it forward.
	os.WriteFile(running, []byte(r.exe+" --proxy-server="+proxy), 0600)
	if code, _ := r.call("POST", "apps/"+id+"/launch", nil); code != 200 || !strings.HasPrefix(r.log(), "start") {
		t.Fatal(code)
	}
	// With another address it has to restart.
	r.call("PUT", "proxy", map[string]string{"address": "127.0.0.1:1"})
	if code, _ := r.call("POST", "apps/"+id+"/launch", nil); code != 409 {
		t.Fatal(code)
	}
	os.Remove(running)

	// The application was uninstalled.
	os.Remove(r.exe)
	if code, out := r.call("POST", "apps/"+id+"/launch", nil); code != 400 || !strings.Contains(out["error"].(string), "找不到应用") {
		t.Fatal(code, out)
	}
	if code, _ := r.call("POST", "apps/nope/launch", nil); code != 404 {
		t.Fatal(code)
	}

	// A terminal always opens a new window.
	term := r.add(App{Name: "终端", Kind: "terminal", Command: "codex"})
	os.WriteFile(running, []byte("x"), 0600)
	if code, _ := r.call("POST", "apps/"+term+"/launch", nil); code != 200 || r.log() != "start 终端 http://127.0.0.1:1 flag=false env=true\n" {
		t.Fatal(code)
	}
}

func TestShortcut(t *testing.T) {
	r := newRig(t)
	id := r.add(App{Name: "Discord", Kind: "app", Path: r.exe, Flag: true, Env: true})
	code, out := r.call("POST", "apps/"+id+"/shortcut", nil)
	file := filepath.Join(r.dir, "desktop", "Discord（代理）.lnk")
	if b, err := os.ReadFile(file); code != 200 || err != nil || string(b) != r.s.launcher()+" run "+id {
		t.Fatal(code, out, err, string(b))
	}
	// A new name moves the shortcut.
	if code, out := r.call("PUT", "apps/"+id, App{Name: "聊天", Kind: "app", Path: r.exe, Env: true}); code != 200 {
		t.Fatal(code, out)
	}
	renamed := filepath.Join(r.dir, "desktop", "聊天（代理）.lnk")
	if _, err := os.Stat(file); err == nil {
		t.Fatal("旧快捷方式还在")
	}
	if _, err := os.Stat(renamed); err != nil {
		t.Fatal(err)
	}
	// The user deleted it by hand: removing still works.
	os.Remove(renamed)
	if code, out := r.call("DELETE", "apps/"+id+"/shortcut", nil); code != 200 || out["apps"].([]any)[0].(map[string]any)["shortcut"] != nil {
		t.Fatal(code, out)
	}
	r.call("POST", "apps/"+id+"/shortcut", nil)
	if code, out := r.call("DELETE", "apps/"+id, nil); code != 200 || len(out["apps"].([]any)) != 0 {
		t.Fatal(code, out)
	}
	if _, err := os.Stat(renamed); err == nil {
		t.Fatal("移除应用后快捷方式还在")
	}
}

// A shortcut is opened: no view, the user is asked through the system.
func TestRun(t *testing.T) {
	r := newRig(t)
	id := r.add(App{Name: "Discord", Kind: "app", Path: r.exe, Flag: true, Env: true})
	r.s.Run(id)
	if got := r.log(); !strings.HasPrefix(got, "alert 还没有代理地址") {
		t.Fatal(got)
	}
	r.s.store.See(proxy)
	r.s.Run(id)
	if got := r.log(); got != "start Discord "+proxy+" flag=true env=true\n" {
		t.Fatal(got)
	}
	running := filepath.Join(r.dir, "fake-running")
	os.WriteFile(running, []byte(r.exe), 0600)
	r.s.Run(id)
	if got := r.log(); !strings.HasPrefix(got, "confirm 「Discord」已在运行") || strings.Contains(got, "start") {
		t.Fatal(got)
	}
	r.s.sys.(*fakeSystem).answer = true
	r.s.Run(id)
	if got := r.log(); !strings.Contains(got, "quit Discord\nstart Discord") {
		t.Fatal(got)
	}
	r.s.Run("gone")
	if got := r.log(); !strings.HasPrefix(got, "alert 这个应用已从") {
		t.Fatal(got)
	}
}

func TestInstalled(t *testing.T) {
	r := newRig(t)
	os.WriteFile(filepath.Join(r.dir, "fake-installed.json"), []byte(`[{"name":"b","path":"/b"},{"name":"A","path":"/a"}]`), 0600)
	req := httptest.NewRequest("GET", "/local/installed", nil)
	req.Header.Set("X-AnyPath-Token", "secret")
	w := httptest.NewRecorder()
	r.s.ServeHTTP(w, req)
	var found []Found
	json.Unmarshal(w.Body.Bytes(), &found)
	if len(found) != 2 || found[0].Name != "A" {
		t.Fatal(w.Body.String())
	}
	if code, out := r.call("POST", "inspect", App{Path: "/x/Electron.exe"}); code != 200 || out["flag"] != true {
		t.Fatal(code, out)
	}
}

// The program copies itself to where shortcuts expect it.
func TestInstall(t *testing.T) {
	r := newRig(t)
	if err := r.s.Install(); err != nil {
		t.Fatal(err)
	}
	self, _ := os.Executable()
	a, _ := os.ReadFile(self)
	b, err := os.ReadFile(r.s.launcher())
	if err != nil || !bytes.Equal(a, b) {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(r.s.launcher()); runtime.GOOS != "windows" && fi.Mode().Perm()&0100 == 0 {
		t.Fatal("副本不可执行")
	}
	if err := r.s.Install(); err != nil {
		t.Fatal(err)
	}
}

// Icons are fetched once and again after the app changes.
func TestIcon(t *testing.T) {
	r := newRig(t)
	id := r.add(App{Name: "Discord", Kind: "app", Path: r.exe, Env: true})
	for range 2 {
		code, out := r.call("GET", "apps/"+id+"/icon", nil)
		if icon, _ := out["icon"].(string); code != 200 || !strings.HasPrefix(icon, "data:image/png;base64,iVBOR") {
			t.Fatal(code, out)
		}
	}
	if got := r.log(); got != "icon Discord\n" {
		t.Fatal(got)
	}
	// No icon: an empty answer, remembered too.
	r.call("PUT", "apps/"+id, App{Name: "无图标", Kind: "app", Path: r.exe, Env: true})
	for range 2 {
		if code, out := r.call("GET", "apps/"+id+"/icon", nil); code != 200 || out["icon"] != "" {
			t.Fatal(code, out)
		}
	}
	if got := r.log(); got != "icon 无图标\n" {
		t.Fatal(got)
	}
	r.call("DELETE", "apps/"+id, nil)
	if _, err := os.Stat(filepath.Join(r.dir, "icons", id+".png")); err == nil {
		t.Fatal("移除后图标缓存还在")
	}
}

func TestWindowsIconFile(t *testing.T) {
	no := func(string) bool { return false }
	if got := winIcon(App{Kind: "terminal"}, no); got != `%SystemRoot%\System32\cmd.exe,0` {
		t.Fatal(got)
	}
	if got := winIconFile(App{Kind: "app", Path: `C:\X\x.exe`}, no); got != `C:\X\x.exe` {
		t.Fatal(got)
	}
}

// Chromium and Electron leave traces whatever the application renames:
// its code in app.asar, the Electron keys in Info.plist, renderer helpers,
// ICU data and .pak resources inside a framework.
func TestMacChromiumSignals(t *testing.T) {
	dir := t.TempDir()
	app := func(name string, files ...string) string {
		root := filepath.Join(dir, name+".app")
		os.MkdirAll(filepath.Join(root, "Contents", "MacOS"), 0700)
		for _, f := range files {
			p := filepath.Join(root, "Contents", filepath.FromSlash(f))
			if strings.HasSuffix(f, "/") {
				os.MkdirAll(p, 0700)
				continue
			}
			os.MkdirAll(filepath.Dir(p), 0700)
			body := ""
			if f == "Info.plist" {
				body = "<key>ElectronAsarIntegrity</key>"
			}
			os.WriteFile(p, []byte(body), 0600)
		}
		return root
	}
	for name, want := range map[string]bool{
		// Renamed framework, code in app.asar.
		"Asar":   macChromium(app("Asar", "Frameworks/Codex Framework.framework/", "Resources/app.asar")),
		"AppDir": macChromium(app("AppDir", "Resources/app/package.json")),
		"Plist":  macChromium(app("Plist", "Info.plist")),
		"Helper": macChromium(app("Helper", "Frameworks/Codex Helper (Renderer).app/")),
		"ICU":    macChromium(app("ICU", "Frameworks/Codex Framework.framework/Versions/A/Resources/icudtl.dat")),
		"Pak":    macChromium(app("Pak", "Frameworks/Browser Framework.framework/Versions/120.0/Resources/resources.pak")),
		"Named":  macChromium(app("Named", "Frameworks/Electron Framework.framework/")),
	} {
		if !want {
			t.Errorf("%s 应判为 Chromium 内核", name)
		}
	}
	// Native applications: Sparkle and Swift libraries are not Chromium.
	for _, a := range []string{
		app("ChatGPT", "Frameworks/Sparkle.framework/Versions/B/Resources/Info.plist", "Frameworks/libswiftCore.dylib", "Resources/Assets.car"),
		app("Empty"),
	} {
		if macChromium(a) {
			t.Errorf("%s 不应判为 Chromium 内核", a)
		}
	}
}

func TestWindowsChromiumSignals(t *testing.T) {
	dir := t.TempDir()
	for name, files := range map[string][]string{
		"icu":      {"icu/x.exe", "icu/icudtl.dat"},
		"snapshot": {"snap/x.exe", "snap/v8_context_snapshot.bin"},
		"pak":      {"pak/x.exe", "pak/chrome_100_percent.pak"},
		"deeper":   {"deep/Update.exe", "deep/app-2.0.1/icudtl.dat"},
	} {
		for _, f := range files {
			p := filepath.Join(dir, filepath.FromSlash(f))
			os.MkdirAll(filepath.Dir(p), 0700)
			os.WriteFile(p, nil, 0600)
		}
		if !winChromium(filepath.Join(dir, filepath.FromSlash(files[0]))) {
			t.Errorf("%s 应判为 Chromium 内核", name)
		}
	}
	os.MkdirAll(filepath.Join(dir, "native"), 0700)
	os.WriteFile(filepath.Join(dir, "native", "x.exe"), nil, 0600)
	os.WriteFile(filepath.Join(dir, "native", "Qt6Core.dll"), nil, 0600)
	if winChromium(filepath.Join(dir, "native", "x.exe")) {
		t.Error("普通程序不应判为 Chromium 内核")
	}
}
