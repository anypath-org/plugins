package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// down is a task on a WebDAV server, checked by hand.
type down struct {
	t     *testing.T
	r     *rig
	d     *dav
	task  Task
	local string
}

func newDown(t *testing.T, edit func(*Task)) *down {
	t.Helper()
	old := retryWait
	retryWait = time.Millisecond
	t.Cleanup(func() { retryWait = old })
	r, d := newRig(t, t.TempDir(), noProxy), newDav(t)
	os.Mkdir(filepath.Join(d.dir, "in"), 0755)
	r.want(201, "POST", "/local/drives", body(d.request("家", "ro")))
	drive, _ := r.s.drives.store.Find("家")
	x := &down{t: t, r: r, d: d, local: t.TempDir()}
	task := Task{Drive: drive.ID, Dir: "in", Local: x.local}
	if edit != nil {
		edit(&task)
	}
	if err := r.s.runner.Add(task); err != nil {
		t.Fatal(err)
	}
	list, _ := r.s.runner.tasks.List()
	x.task = list[0]
	return x
}

var clock = time.Now().Add(-time.Hour).Truncate(time.Second)

// put writes a file on the server with a new modification time.
func (x *down) put(name, text string) {
	x.t.Helper()
	write(x.t, filepath.Join(x.d.dir, "in", name), text)
	clock = clock.Add(2 * time.Second)
	os.Chtimes(filepath.Join(x.d.dir, "in", name), clock, clock)
}

func (x *down) del(name string) { os.RemoveAll(filepath.Join(x.d.dir, "in", name)) }

func write(t *testing.T, file, text string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(file), 0755)
	if err := os.WriteFile(file, []byte(text), 0644); err != nil {
		t.Fatal(err)
	}
}

// check runs the task once and returns the result.
func (x *down) check() result {
	x.t.Helper()
	r := x.r.s.runner
	r.mu.Lock()
	c := &check{task: x.task, st: r.state(x.task.ID)}
	r.mu.Unlock()
	c.run(context.Background(), x.r.s.drives)
	return c.st.Last
}

func (x *down) ok(got int) {
	x.t.Helper()
	if l := x.check(); l.Error != "" || l.Fails != 0 || l.Got != got {
		x.t.Fatalf("%+v, want %d files", l, got)
	}
}

// have compares the local folder, without the trash, with name=content.
func (x *down) have(want ...string) {
	x.t.Helper()
	got := []string{}
	filepath.WalkDir(x.local, func(p string, e os.DirEntry, err error) error {
		rel, _ := filepath.Rel(x.local, p)
		if e.IsDir() {
			if rel == trashDir {
				return filepath.SkipDir
			}
			return nil
		}
		b, _ := os.ReadFile(p)
		got = append(got, filepath.ToSlash(rel)+"="+string(b))
		return nil
	})
	slices.Sort(want)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		x.t.Fatalf("have %q, want %q", got, want)
	}
}

func (x *down) trashed(want ...string) {
	x.t.Helper()
	got := []string{}
	for _, it := range trash([]Task{x.task}) {
		b, _ := os.ReadFile(filepath.Join(x.local, trashDir, it.ID, "item"))
		got = append(got, it.Path+"="+string(b))
	}
	slices.Sort(got)
	if !slices.Equal(got, want) {
		x.t.Fatalf("trash %q, want %q", got, want)
	}
}

func TestOnlyNew(t *testing.T) {
	x := newDown(t, nil)
	x.put("a.txt", "one")
	x.put("深/层/b.txt", "two")
	x.put("empty", "")
	x.ok(3)
	x.have("a.txt=one", "深/层/b.txt=two", "empty=")
	if fi, _ := os.Stat(filepath.Join(x.local, "a.txt")); time.Since(fi.ModTime()) < 30*time.Minute {
		t.Fatal("modification time not kept", fi.ModTime())
	}
	x.ok(0)
	// Neither changes nor deletions on either side bring anything back.
	os.Remove(filepath.Join(x.local, "a.txt"))
	x.put("a.txt", "changed")
	x.del("深")
	x.put("c.txt", "three")
	x.ok(1)
	x.have("深/层/b.txt=two", "empty=", "c.txt=three")
	// The record survives a restart.
	x.r.s.runner.states = map[string]*state{}
	x.ok(0)
	// A new file with an old name is new, and leaves the old one alone.
	x.put("深/层/b.txt", "another")
	x.ok(1)
	x.have("深/层/b.txt=two", "深/层/b (2).txt=another", "empty=", "c.txt=three")
	x.ok(0)
}

func TestHalfUploaded(t *testing.T) {
	x := newDown(t, nil)
	x.put("big.bin", "ha")
	x.ok(1)
	x.put("big.bin", "half")
	x.ok(1)
	x.have("big.bin=half")
	x.ok(0)
	x.put("big.bin", "half and more")
	x.ok(0)
	x.have("big.bin=half")
	x.trashed()
}

func TestLater(t *testing.T) {
	x := newDown(t, func(t *Task) { t.Later = true })
	x.put("old.txt", "old")
	x.ok(0)
	x.put("new.txt", "new")
	x.put("old.txt", "older")
	x.ok(1)
	x.have("new.txt=new")
}

func TestExistingFiles(t *testing.T) {
	x := newDown(t, nil)
	x.put("same.txt", "12345")
	x.put("other.txt", "12345")
	write(t, filepath.Join(x.local, "same.txt"), "12345")
	write(t, filepath.Join(x.local, "other.txt"), "mine")
	x.ok(1)
	x.have("same.txt=12345", "other.txt=mine", "other (2).txt=12345")
	x.ok(0)
}

func TestMirror(t *testing.T) {
	x := newDown(t, func(t *Task) { t.Mirror = true })
	x.put("a.txt", "one")
	x.put("d/b.txt", "two")
	x.put("d/c.txt", "three")
	write(t, filepath.Join(x.local, "mine.txt"), "mine")
	x.ok(3)
	x.have("a.txt=one", "d/b.txt=two", "d/c.txt=three", "mine.txt=mine")
	x.put("a.txt", "ONE")
	x.del("d")
	if l := x.check(); l.Got != 1 || l.Moved != 3 {
		t.Fatalf("%+v", l)
	}
	x.have("a.txt=ONE", "mine.txt=mine")
	x.trashed("a.txt=one", "d/b.txt=two", "d/c.txt=three")
	if _, err := os.Stat(filepath.Join(x.local, "d")); err == nil {
		t.Fatal("empty folder left")
	}
	// Deleted or changed here: left alone until the drive changes, so a
	// check that finds nothing new does not read the local folder.
	os.Remove(filepath.Join(x.local, "a.txt"))
	x.ok(0)
	x.have("mine.txt=mine")
	write(t, filepath.Join(x.local, "a.txt"), "edited")
	x.ok(0)
	x.have("a.txt=edited", "mine.txt=mine")

	// Restoring, through the settings channel.
	var got struct{ Trash []trashItem }
	json.Unmarshal([]byte(x.r.want(200, "GET", "/local/trash", "")), &got)
	for _, it := range got.Trash {
		code := 200
		if it.Path == "a.txt" {
			code = 400 // taken
		}
		x.r.want(code, "POST", "/local/trash/restore", body(map[string]string{"task": it.Task, "id": it.ID}))
	}
	x.r.want(400, "POST", "/local/trash/restore", body(map[string]string{"task": x.task.ID, "id": ".."}))
	x.have("a.txt=edited", "mine.txt=mine", "d/b.txt=two", "d/c.txt=three")
	x.ok(0) // restored files are the user's
	x.have("a.txt=edited", "mine.txt=mine", "d/b.txt=two", "d/c.txt=three")
	cleanTrash([]Task{x.task}, time.Now().Add(29*24*time.Hour))
	x.trashed("a.txt=one")
	cleanTrash([]Task{x.task}, time.Now().Add(31*24*time.Hour))
	x.trashed()
}

// deny answers with an error for folders below the path.
func (x *down) front(h func(http.ResponseWriter, *http.Request, http.Handler)) {
	inner := x.d.Config.Handler
	x.d.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h(w, r, inner) })
}

func TestMirrorTakesNothingAwayWithoutAFullList(t *testing.T) {
	x := newDown(t, func(t *Task) { t.Mirror = true })
	broken := false
	x.front(func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if broken && strings.HasPrefix(r.URL.Path, "/in/bad") {
			w.WriteHeader(403)
			return
		}
		next.ServeHTTP(w, r)
	})
	x.put("a.txt", "a")
	x.put("bad/b.txt", "b")
	x.ok(2)
	broken = true
	x.del("a.txt")
	x.put("c.txt", "c")
	l := x.check()
	if l.Got != 1 || l.Moved != 0 || l.Fails != 1 || l.Failed[0].Path != "bad/" {
		t.Fatalf("%+v", l)
	}
	x.have("a.txt=a", "bad/b.txt=b", "c.txt=c")
	broken = false
	if l := x.check(); l.Moved != 1 {
		t.Fatalf("%+v", l)
	}
	// All at once: the disk behind the server is probably missing.
	x.del("bad")
	x.del("c.txt")
	if l := x.check(); l.Moved != 0 || !strings.Contains(l.Error, "变空") {
		t.Fatalf("%+v", l)
	}
	x.del("")
	if l := x.check(); l.Moved != 0 || !strings.Contains(l.Error, "找不到这个目录") {
		t.Fatalf("%+v", l)
	}
	x.have("bad/b.txt=b", "c.txt=c")
}

func TestMirrorAfterOnlyNew(t *testing.T) {
	x := newDown(t, nil)
	x.put("a.txt", "a")
	x.put("b.txt", "b")
	x.ok(2)
	x.del("a.txt")
	x.ok(0)
	x.task.Mirror = true
	x.ok(0)
	x.have("a.txt=a", "b.txt=b") // it was kept on purpose
}

func TestMissingLocalFolder(t *testing.T) {
	for _, mirror := range []bool{false, true} {
		x := newDown(t, func(t *Task) { t.Mirror = mirror })
		x.put("a.txt", "a")
		x.ok(1)
		away := x.local + "-away"
		os.Rename(x.local, away)
		// Nothing new on the drive: the local folder, perhaps on a sleeping
		// or unplugged disk, is not looked at.
		x.ok(0)
		// Something to write: the folder is missing, nothing is created and
		// the record stays as it was.
		x.put("a.txt", "A")
		x.put("b.txt", "b")
		if l := x.check(); !strings.Contains(l.Error, "本地文件夹不存在") || l.Got != 0 {
			t.Fatalf("mirror %v: %+v", mirror, l)
		}
		if _, err := os.Stat(x.local); err == nil {
			t.Fatalf("mirror %v: folder created", mirror)
		}
		os.Rename(away, x.local)
		if mirror {
			x.ok(2)
			x.have("a.txt=A", "b.txt=b")
		} else {
			x.ok(1)
			x.have("a.txt=a", "b.txt=b")
		}
	}
}

func TestFilter(t *testing.T) {
	x := newDown(t, func(t *Task) { t.Kind, t.Min = "video", 3 })
	x.put("a.MP4", "movie")
	x.put("ad.mp4", "x")
	x.put("a.txt", "notes")
	x.ok(1)
	x.have("a.MP4=movie")
	// What was filtered out is still new.
	x.task.Kind, x.task.Ext = "custom", []string{"txt"}
	x.ok(1)
	x.have("a.MP4=movie", "a.txt=notes")
	// A filter is no deletion.
	x.task.Mirror = true
	x.ok(0)
	x.have("a.MP4=movie", "a.txt=notes")
}

func TestResume(t *testing.T) {
	x := newDown(t, nil)
	text := strings.Repeat("0123456789", 100_000)
	var ranges []string
	cut := true
	x.front(func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if r.Method != "GET" {
			next.ServeHTTP(w, r)
			return
		}
		ranges = append(ranges, r.Header.Get("Range"))
		if cut {
			w.Header().Set("Content-Length", fmt.Sprint(len(text)))
			w.Write([]byte(text[:400_000]))
			w.(http.Flusher).Flush()
			cut = false
			panic(http.ErrAbortHandler)
		}
		next.ServeHTTP(w, r)
	})
	x.put("big.bin", text)
	x.ok(1)
	x.have("big.bin=" + text)
	if len(ranges) != 2 || ranges[0] != "" || !strings.HasPrefix(ranges[1], "bytes=") || ranges[1] == "bytes=0-" {
		t.Fatal(ranges)
	}

	// A later check goes on as well, unless the file is another one.
	for _, changed := range []bool{false, true} {
		ranges = nil
		name := fmt.Sprintf("later-%v.bin", changed)
		x.put(name, text)
		x.task.Dir = "in"
		f, _ := x.r.s.drives.Fs(context.Background(), x.task.Drive)
		c := &check{task: x.task, st: &state{Files: map[string]*record{}}}
		items, _, _ := c.scan(context.Background(), f)
		i := slices.IndexFunc(items, func(it item) bool { return it.path == name })
		write(t, filepath.Join(x.local, partDir, partName(items[i])), text[:777])
		want := "bytes=777-"
		if changed {
			x.put(name, strings.ToUpper(text[:500_000])+"changed")
			want = ""
		}
		x.ok(1)
		if len(ranges) != 1 || !strings.HasPrefix(ranges[0], want) || want == "" && ranges[0] != "" {
			t.Fatal(changed, ranges)
		}
		if _, err := os.Stat(filepath.Join(x.local, partDir)); err == nil {
			t.Fatal("unfinished files left")
		}
	}
}

func TestServerWithoutRanges(t *testing.T) {
	x := newDown(t, nil)
	x.put("a.bin", strings.Repeat("x", 1000))
	f, _ := x.r.s.drives.Fs(context.Background(), x.task.Drive)
	c := &check{task: x.task, st: &state{Files: map[string]*record{}}}
	items, _, _ := c.scan(context.Background(), f)
	write(t, filepath.Join(x.local, partDir, partName(items[0])), strings.Repeat("y", 100))
	x.front(func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		r.Header.Del("Range")
		next.ServeHTTP(w, r)
	})
	x.ok(1)
	x.have("a.bin=" + strings.Repeat("x", 1000))
}

func TestOneFailureLeavesTheRest(t *testing.T) {
	x := newDown(t, nil)
	bad := true
	x.front(func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if bad && r.Method == "GET" && strings.HasSuffix(r.URL.Path, "b.txt") {
			w.WriteHeader(500)
			return
		}
		next.ServeHTTP(w, r)
	})
	for _, n := range []string{"a.txt", "b.txt", "c.txt", "d.txt", "e.txt"} {
		x.put(n, n)
	}
	if l := x.check(); l.Got != 4 || l.Fails != 1 || l.Failed[0].Path != "b.txt" {
		t.Fatalf("%+v", l)
	}
	bad = false
	x.ok(1)
}

func TestFullDisk(t *testing.T) {
	x := newDown(t, nil)
	x.put("a.txt", "a")
	old := available
	defer func() { available = old }()
	available = func(string) (int64, error) { return keepFree, nil }
	if l := x.check(); l.Got != 0 || l.Fails != 0 || !strings.Contains(l.Error, "空间不足") {
		t.Fatalf("%+v", l)
	}
	x.have()
	available = old
	x.ok(1)
}

func TestNames(t *testing.T) {
	for _, p := range []string{trashDir + "/x", partDir + "/x"} {
		if localName(p) != "" {
			t.Fatal(p)
		}
	}
	for _, p := range []string{"a/../b", "../b"} {
		if n := localName(p); strings.Contains("/"+n+"/", "/../") {
			t.Fatal(p, n)
		}
	}
	if runtime.GOOS == "linux" && localName("a:b/c") != "a:b/c" {
		t.Fatal(localName("a:b/c"))
	}
}

// Files with an ID are followed when they are renamed on the drive.
func TestRenamed(t *testing.T) {
	for _, mirror := range []bool{false, true} {
		x := newDown(t, func(t *Task) { t.Mirror = mirror })
		x.put("a.txt", "a")
		x.ok(1)
		st := x.r.s.runner.state(x.task.ID)
		r := st.Files["a.txt"]
		r.ID = "42"
		c := &check{task: x.task, st: st}
		if err := c.apply(context.Background(), []item{{path: "new/b.txt", size: r.Size, mod: r.Mod, id: "42"}}, true); err != nil {
			t.Fatal(err)
		}
		if c.got != 0 || c.moved != 0 || len(st.Files) != 1 {
			t.Fatal(c.got, c.moved, st.Files)
		}
		if mirror {
			x.have("new/b.txt=a")
		} else {
			x.have("a.txt=a")
		}
	}
}

func (x *down) wait(what string, ok func(shownTask) bool) shownTask {
	x.t.Helper()
	var last string
	for range 400 {
		last = x.r.want(200, "GET", "/local/downloads", "")
		var l struct{ Downloads []shownTask }
		json.Unmarshal([]byte(last), &l)
		if len(l.Downloads) == 1 && ok(l.Downloads[0]) {
			return l.Downloads[0]
		}
		time.Sleep(10 * time.Millisecond)
	}
	x.t.Fatalf("%s: %s", what, last)
	return shownTask{}
}

func TestRunner(t *testing.T) {
	x := newDown(t, nil)
	hold := make(chan struct{})
	x.front(func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if r.Method == "GET" && strings.HasSuffix(r.URL.Path, "slow.bin") && r.Header.Get("Range") == "" {
			w.Header().Set("Content-Length", "600000")
			w.Write(make([]byte, 300_000))
			w.(http.Flusher).Flush()
			select {
			case <-hold:
			case <-r.Context().Done():
			}
			panic(http.ErrAbortHandler)
		}
		next.ServeHTTP(w, r)
	})
	defer close(hold)
	write(t, filepath.Join(x.d.dir, "in", "slow.bin"), string(make([]byte, 600_000)))
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go x.r.s.runner.Loop(ctx)
	s := x.wait("download", func(s shownTask) bool { return s.Now != nil && s.Now.Got >= 250_000 })
	if s.DriveName != "家" || s.Now.Bytes != 600_000 || !slices.Equal(s.Now.Current, []string{"slow.bin"}) {
		t.Fatalf("%+v %+v", s, s.Now)
	}
	path := "/local/downloads/" + x.task.ID
	x.r.want(200, "POST", path+"/pause", "")
	x.wait("pause", func(s shownTask) bool { return s.Now == nil && s.Paused })
	x.r.want(400, "POST", path+"/check", "")
	x.have(partOf(t, x))
	x.r.want(200, "POST", path+"/resume", "")
	x.wait("resume", func(s shownTask) bool { return s.Now == nil && s.Last.Got == 1 })

	x.put("more.txt", "more")
	x.r.want(200, "POST", path+"/check", "")
	x.wait("check", func(s shownTask) bool {
		_, err := os.Stat(filepath.Join(x.local, "more.txt"))
		return err == nil && s.Now == nil
	})

	// Another folder of the drive: a new start.
	x.put("sub/s.txt", "s")
	task := x.task
	task.Dir = "in/sub"
	x.r.want(200, "PUT", path, body(task))
	x.wait("edit", func(s shownTask) bool {
		_, err := os.Stat(filepath.Join(x.local, "s.txt"))
		return err == nil && s.Now == nil
	})

	// A new password goes unnoticed, another starting folder does not.
	l := x.r.drives().Drives[0]
	req := x.d.request("家", "ro")
	x.r.want(200, "PUT", "/local/drives/"+l.ID, body(req))
	x.put("sub/t.txt", "t")
	x.r.want(200, "POST", path+"/check", "")
	x.wait("new account", func(s shownTask) bool {
		_, err := os.Stat(filepath.Join(x.local, "t.txt"))
		return err == nil && !s.Paused
	})
	req.Root = "in"
	x.r.want(200, "PUT", "/local/drives/"+x.r.drives().Drives[0].ID, body(req))
	x.wait("moved", func(s shownTask) bool { return s.Paused && s.Note != "" && s.DriveName == "家" })

	x.r.want(200, "DELETE", "/local/drives/"+x.r.drives().Drives[0].ID, "")
	if got := x.r.want(200, "GET", "/local/downloads", ""); !strings.Contains(got, `"downloads":[]`) {
		t.Fatal(got)
	}
	if _, err := os.Stat(filepath.Join(x.local, "s.txt")); err != nil {
		t.Fatal("downloaded file removed")
	}
	for range 100 {
		if _, err := os.Stat(stateFile(x.r.data, x.task.ID)); err != nil {
			return
		}
		x.r.s.runner.poke()
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("record left")
}

func partOf(t *testing.T, x *down) string {
	list, _ := os.ReadDir(filepath.Join(x.local, partDir))
	if len(list) != 1 {
		t.Fatal(list)
	}
	b, _ := os.ReadFile(filepath.Join(x.local, partDir, list[0].Name()))
	return partDir + "/" + list[0].Name() + "=" + string(b)
}

func TestTaskChecks(t *testing.T) {
	x := newDown(t, nil)
	ok := Task{Drive: x.task.Drive, Dir: "in", Local: t.TempDir()}
	for name, edit := range map[string]func(*Task){
		"没有这个网盘": func(t *Task) { t.Drive = "x" },
		"目录无效":   func(t *Task) { t.Dir = "a/../b" },
		"请选择":    func(t *Task) { t.Local = "" },
		"完整路径":   func(t *Task) { t.Local = "a/b" },
		"不存在":    func(t *Task) { t.Local += "/none" },
		"重叠":     func(t *Task) { t.Local = x.local },
		"间隔":     func(t *Task) { t.Every = -1 },
		"大小范围":   func(t *Task) { t.Min, t.Max = 5, 4 },
		"类型无效":   func(t *Task) { t.Kind = "x" },
		"请填写扩展名": func(t *Task) { t.Kind = "custom"; t.Ext = []string{" . "} },
	} {
		task := ok
		edit(&task)
		if got := x.r.want(400, "POST", "/local/downloads", body(task)); !strings.Contains(got, name) {
			t.Errorf("%s: %s", name, got)
		}
	}
	inner := ok
	inner.Local = filepath.Join(x.local, "sub")
	os.Mkdir(inner.Local, 0755)
	if got := x.r.want(400, "POST", "/local/downloads", body(inner)); !strings.Contains(got, "重叠") {
		t.Error(got)
	}
	ok.Kind, ok.Ext = "custom", []string{"*.MP4", " .mkv", "mp4"}
	x.r.want(200, "POST", "/local/downloads", body(ok))
	list, _ := x.r.s.runner.tasks.List()
	if got := list[1]; !slices.Equal(got.Ext, []string{"mp4", "mkv"}) || got.Every != 15 {
		t.Fatalf("%+v", got)
	}
	// Other devices neither see nor reach any of it.
	for _, p := range []string{"downloads", "trash", "folders"} {
		x.r.want(404, "GET", svc+p, "")
		x.r.want(404, "GET", "/svc/drives/"+p, "")
	}
	os.MkdirAll(filepath.Join(x.d.dir, "in", "b", "c"), 0755)
	x.put("f.txt", "f")
	if got := x.r.want(200, "POST", "/local/folders", body(map[string]string{"drive": x.task.Drive, "path": "in"})); strings.TrimSpace(got) != `{"folders":["b"]}` {
		t.Fatal(got)
	}
}

func TestDownloadCommands(t *testing.T) {
	x := newDown(t, nil)
	var out strings.Builder
	run := func(args ...string) error { out.Reset(); return command(x.r.s, args, strings.NewReader(""), &out) }
	dir := t.TempDir()
	if err := run("download", "add", "--mirror", "--every=30", "家:in/深", dir); err != nil {
		t.Fatal(err)
	}
	if err := run("downloads"); err != nil || !strings.Contains(out.String(), "2\t家:in/深\t"+dir+"\t与网盘保持一致\t每 30 分钟") {
		t.Fatal(err, out.String())
	}
	if run("download", "remove", "3") == nil || run("download", "add", "没有:x", dir) == nil {
		t.Fatal("accepted")
	}
	if err := run("download", "remove", "1"); err != nil {
		t.Fatal(err)
	}
	if run("downloads"); strings.Count(out.String(), "\n") != 1 || !strings.Contains(out.String(), "in/深") {
		t.Fatal(out.String())
	}
}
