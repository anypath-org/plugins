package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func write(t *testing.T, p, body string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// place writes a new file whole: written under a part name and renamed, so
// a watcher never sees it half written. On macOS a plain write can be read
// empty when the folder changes, and the full re-read a few seconds later
// then reports the file a second time.
func place(t *testing.T, p, body string) {
	t.Helper()
	part := filepath.Join(filepath.Dir(p), "."+filepath.Base(p)+partSuffix)
	write(t, part, body)
	if err := os.Rename(part, p); err != nil {
		t.Fatal(err)
	}
}

func TestTree(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.rw, "a.txt"), "aa")
	write(t, filepath.Join(r.rw, "子/b.txt"), "bbb")
	write(t, filepath.Join(r.rw, "子/.DS_Store"), "x")
	write(t, filepath.Join(r.rw, "Thumbs.db"), "x")
	write(t, filepath.Join(r.rw, ".anypath-trash/old"), "x")
	write(t, filepath.Join(r.rw, "子/.c.txt.anypath-part"), "x")
	os.Symlink("/etc", filepath.Join(r.rw, "link"))
	os.Symlink("a.txt", filepath.Join(r.rw, "子/alias"))
	when := time.UnixMilli(1700000000000)
	os.Chtimes(filepath.Join(r.rw, "a.txt"), when, when)

	code, body, h := r.do("GET", files+"文档?tree", nil)
	if code != 200 || !strings.HasPrefix(h.Get("Content-Type"), "application/x-ndjson") {
		t.Fatalf("tree: %d %s", code, body)
	}
	var got []string
	lines := strings.Split(strings.TrimSpace(string(body)), "\n")
	for _, l := range lines[:len(lines)-1] {
		var e treeEntry
		if err := json.Unmarshal([]byte(l), &e); err != nil {
			t.Fatal(err)
		}
		got = append(got, e.Path)
		if e.Path == "a.txt" && (e.Size != 2 || e.Modified != when.UnixMilli() || e.Dir) {
			t.Fatalf("a.txt: %+v", e)
		}
		if e.Path == "子" && !e.Dir {
			t.Fatalf("子: %+v", e)
		}
	}
	slices.Sort(got)
	if want := []string{"a.txt", "子", "子/b.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("tree = %v, want %v", got, want)
	}
	if lines[len(lines)-1] != `{"end":true}` {
		t.Fatalf("no end line: %q", lines[len(lines)-1])
	}

	// A folder below the share lists paths relative to it.
	_, body, _ = r.do("GET", files+"文档/子?tree", nil)
	if !strings.HasPrefix(string(body), `{"path":"b.txt"`) {
		t.Fatalf("sub tree: %s", body)
	}
	if _, body, _ := r.do("GET", files+"文档/a.txt?tree", nil); !strings.HasPrefix(string(body), `{"path":"","size":2,"modified":1700000000000}`+"\n") {
		t.Fatalf("tree of a file: %s", body)
	}
}

func TestTreeUnreadable(t *testing.T) {
	if os.Getuid() == 0 || os.PathSeparator == '\\' {
		t.Skip("permissions")
	}
	r := newRig(t)
	write(t, filepath.Join(r.rw, "锁/x"), "x")
	os.Chmod(filepath.Join(r.rw, "锁"), 0)
	t.Cleanup(func() { os.Chmod(filepath.Join(r.rw, "锁"), 0o755) })
	_, body, _ := r.do("GET", files+"文档?tree", nil)
	if !strings.Contains(string(body), `{"path":"锁","dir":true,"size":0,"modified":0,"error":true}`) {
		t.Fatalf("unreadable folder not marked: %s", body)
	}
}

type watchAnswer struct {
	Cursor string   `json:"cursor"`
	Paths  []string `json:"paths"`
	Reset  bool     `json:"reset"`
	Poll   int      `json:"poll"`
	Reason string   `json:"reason"`
}

func (r *rig) watch(folder, cursor string) watchAnswer {
	r.t.Helper()
	code, body, _ := r.do("GET", files+folder+"?watch="+cursor, nil)
	var a watchAnswer
	if code != 200 || json.Unmarshal(body, &a) != nil {
		r.t.Fatalf("watch: %d %s", code, body)
	}
	return a
}

// changed waits for the next answer that names a path, doing act first.
func (r *rig) changed(folder string, cursor *string, act func()) []string {
	r.t.Helper()
	time.AfterFunc(100*time.Millisecond, act)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		a := r.watch(folder, *cursor)
		*cursor = a.Cursor
		if a.Reset || a.Poll != 0 {
			r.t.Fatalf("unexpected answer %+v", a)
		}
		if len(a.Paths) > 0 {
			slices.Sort(a.Paths)
			return a.Paths
		}
	}
	r.t.Fatal("no change reported")
	return nil
}

func shortWatch(t *testing.T) {
	old := watchWait
	watchWait = 2 * time.Second
	t.Cleanup(func() { watchWait = old })
}

func TestWatch(t *testing.T) {
	shortWatch(t)
	r := newRig(t)
	t.Cleanup(r.s.watches.Close)
	write(t, filepath.Join(r.rw, "a.txt"), "a")
	first := r.watch("文档", "")
	if first.Cursor == "" || len(first.Paths) > 0 {
		t.Fatalf("first answer: %+v", first)
	}
	c := first.Cursor
	has := func(paths []string, want string) {
		t.Helper()
		if !slices.Contains(paths, want) {
			t.Fatalf("paths %v lack %q", paths, want)
		}
	}
	has(r.changed("文档", &c, func() { place(t, filepath.Join(r.rw, "new.txt"), "n") }), "new.txt")
	has(r.changed("文档", &c, func() {
		f, _ := os.OpenFile(filepath.Join(r.rw, "a.txt"), os.O_APPEND|os.O_WRONLY, 0)
		f.WriteString("more")
		f.Close()
	}), "a.txt")
	p := r.changed("文档", &c, func() { os.Rename(filepath.Join(r.rw, "new.txt"), filepath.Join(r.rw, "renamed.txt")) })
	has(p, "renamed.txt")
	has(p, "new.txt")
	has(r.changed("文档", &c, func() { os.Remove(filepath.Join(r.rw, "a.txt")) }), "a.txt")
	// New folders are watched too.
	has(r.changed("文档", &c, func() { os.Mkdir(filepath.Join(r.rw, "夹"), 0o755) }), "夹")
	time.Sleep(200 * time.Millisecond)
	has(r.changed("文档", &c, func() { place(t, filepath.Join(r.rw, "夹/深.txt"), "d") }), "夹/深.txt")
	// The service's own files are not reported.
	os.MkdirAll(filepath.Join(r.rw, ".anypath-trash"), 0o755)
	time.Sleep(time.Second)
	a := r.watch("文档", c)
	if len(a.Paths) > 0 {
		t.Fatalf("own files reported: %v", a.Paths)
	}
	c = a.Cursor

	// A watch on a folder below the share gets paths relative to it and
	// nothing from elsewhere.
	sub := r.watch("文档/夹", "").Cursor
	has(r.changed("文档/夹", &sub, func() {
		place(t, filepath.Join(r.rw, "外.txt"), "o")
		time.Sleep(500 * time.Millisecond)
		place(t, filepath.Join(r.rw, "夹/内.txt"), "i")
	}), "内.txt")
}

func TestWatchTimeoutAndReset(t *testing.T) {
	old := watchWait
	watchWait = 300 * time.Millisecond
	t.Cleanup(func() { watchWait = old })
	r := newRig(t)
	t.Cleanup(r.s.watches.Close)
	c := r.watch("文档", "").Cursor
	start := time.Now()
	a := r.watch("文档", c)
	if a.Cursor != c || len(a.Paths) > 0 || a.Reset || time.Since(start) < 250*time.Millisecond {
		t.Fatalf("quiet answer: %+v after %v", a, time.Since(start))
	}
	// A cursor from another run of the program, or garbage: read everything again.
	for _, bad := range []string{"0123456789ab.0", "x", strings.Split(c, ".")[0] + ".999"} {
		if a := r.watch("文档", bad); !a.Reset || a.Cursor == "" {
			t.Fatalf("cursor %q: %+v", bad, a)
		}
	}
	if code, _, _ := r.do("GET", files+"没有?watch=", nil); code != 404 {
		t.Fatalf("unknown share: %d", code)
	}
}

func TestWatchLostEvents(t *testing.T) {
	shortWatch(t)
	keep := watchKeep
	watchKeep = 3
	t.Cleanup(func() { watchKeep = keep })
	r := newRig(t)
	t.Cleanup(r.s.watches.Close)
	c := r.watch("文档", "").Cursor
	f := r.s.watches.folders[mustAbs(t, r.rw)]
	for i := range 5 {
		f.add("f" + string(rune('0'+i)))
	}
	if a := r.watch("文档", c); !a.Reset {
		t.Fatalf("lost changes not reset: %+v", a)
	}
	// "." (overflow) means the whole folder.
	c = r.watch("文档", "").Cursor
	f.add("x")
	f.add(".")
	if a := r.watch("文档", c); !reflect.DeepEqual(a.Paths, []string{""}) {
		t.Fatalf("overflow: %+v", a)
	}
}

func mustAbs(t *testing.T, p string) string {
	a, err := filepath.Abs(p)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestWatchPoll(t *testing.T) {
	start := startWatch
	startWatch = func(string, func(string), func(error)) (func(), error) {
		return nil, errors.New("不能监听")
	}
	t.Cleanup(func() { startWatch = start })
	r := newRig(t)
	t.Cleanup(r.s.watches.Close)
	if a := r.watch("文档", ""); a.Poll != 60 || a.Reason != "不能监听" || a.Cursor == "" {
		t.Fatalf("poll answer: %+v", a)
	}
	// A watch that stops working later turns into polling too.
	startWatch = func(_ string, _ func(string), failed func(error)) (func(), error) {
		time.AfterFunc(200*time.Millisecond, func() { failed(errors.New("坏了")) })
		return func() {}, nil
	}
	r2 := newRig(t)
	t.Cleanup(r2.s.watches.Close)
	c := r2.watch("文档", "").Cursor
	if a := r2.watch("文档", c); a.Poll != 60 || a.Reason != "坏了" {
		t.Fatalf("failed watch: %+v", a)
	}
}

func TestBelow(t *testing.T) {
	for _, c := range []struct {
		rel, under, want string
		ok               bool
	}{
		{".", "a", "", true},
		{"x", ".", "x", true},
		{"a", "a/b", "", true},
		{"a/b", "a/b", "", true},
		{"a/b/c", "a/b", "c", true},
		{"a/bc", "a/b", "", false},
		{"z", "a", "", false},
	} {
		if got, ok := below(c.rel, c.under); got != c.want || ok != c.ok {
			t.Errorf("below(%q, %q) = %q %v", c.rel, c.under, got, ok)
		}
	}
	for in, want := range map[string]string{`a\b.txt`: "a/b.txt", `x\.anypath-trash\1`: "", `x\Thumbs.db`: "", `.f.anypath-part`: ""} {
		if got := cleanChange(in); got != want {
			t.Errorf("cleanChange(%q) = %q", in, got)
		}
	}
}

// The macOS watcher's folder snapshots, which run anywhere.
func TestScanner(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "a.txt"), "a")
	write(t, filepath.Join(root, "d/b.txt"), "b")
	var got []string
	s := newScanner(root, func(p string) { got = append(got, p) })
	watched := map[string]bool{}
	s.watch = func(rel string) error { watched[rel] = true; return nil }
	s.unwatch = func(rel string) { delete(watched, rel) }
	if err := s.add("."); err != nil || len(got) > 0 || !watched["d"] {
		t.Fatalf("add: %v %v %v", err, got, watched)
	}
	expect := func(want ...string) {
		t.Helper()
		slices.Sort(got)
		slices.Sort(want)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("reported %v, want %v", got, want)
		}
		got = nil
	}
	write(t, filepath.Join(root, "c.txt"), "c")
	os.Rename(filepath.Join(root, "d"), filepath.Join(root, "e"))
	s.diff(".")
	expect("c.txt", "d", "e")
	if watched["d"] || !watched["e"] {
		t.Fatalf("watched after move: %v", watched)
	}
	// Content changes are only found by reading everything again.
	write(t, filepath.Join(root, "e/b.txt"), "bigger")
	write(t, filepath.Join(root, "e/sub/x"), "x")
	write(t, filepath.Join(root, ".DS_Store"), "x")
	if _, err := s.all(); err != nil {
		t.Fatal(err)
	}
	expect("e/b.txt", "e/sub")
	os.RemoveAll(filepath.Join(root, "e"))
	s.diff("e") // the folder's own event: gone, so its parent reports it
	expect("e")
	if len(watched) != 1 {
		t.Fatalf("still watching %v", watched)
	}
	s.watch = func(string) error { return errTooMany }
	os.Mkdir(filepath.Join(root, "f"), 0o755)
	if err := s.diff("."); !errors.Is(err, errTooMany) {
		t.Fatalf("watch limit: %v", err)
	}
	if rescanEvery(0) != 3*time.Second || rescanEvery(time.Second) != 10*time.Second || rescanEvery(time.Hour) != time.Minute {
		t.Fatal("rescanEvery")
	}
}

var errTooMany = errors.New("too many")
