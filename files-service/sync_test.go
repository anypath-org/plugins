package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const srcDevice = "0123456789abcdef0123456789abcdef"

// syncRig is a source and a syncing files-service with a stand-in for the
// device program's outbound entry between them.
type syncRig struct {
	t       *testing.T
	src     atomic.Pointer[Service]
	srcData string
	srcDir  string // the share 照片
	dst     *Service
	local   string
	offline atomic.Bool
	mu      sync.Mutex
	gets    []string // file downloads: path and Range
	cut     map[string]int64
	slow    map[string]chan struct{} // downloads held until closed
}

func fastSync(t *testing.T) {
	saved := []time.Duration{watchWait, watchMerge, syncStable, syncRetry, syncPollUnit, syncFull}
	watchWait, watchMerge, syncStable, syncRetry, syncPollUnit = time.Second, 50*time.Millisecond, 300*time.Millisecond, 200*time.Millisecond, 20*time.Millisecond
	t.Cleanup(func() {
		watchWait, watchMerge, syncStable, syncRetry, syncPollUnit, syncFull = saved[0], saved[1], saved[2], saved[3], saved[4], saved[5]
	})
}

func newSyncRig(t *testing.T) *syncRig {
	fastSync(t)
	r := &syncRig{t: t, srcData: t.TempDir(), srcDir: t.TempDir(), local: filepath.Join(t.TempDir(), "本机"), cut: map[string]int64{}, slow: map[string]chan struct{}{}}
	os.Mkdir(r.local, 0o755)
	src := NewService(r.srcData, token)
	if err := src.store.Save([]Share{{Name: "照片", Path: r.srcDir, Mode: "ro"}}); err != nil {
		t.Fatal(err)
	}
	r.src.Store(src)
	peers := httptest.NewServer(http.HandlerFunc(r.forward))
	t.Cleanup(peers.Close)
	r.dst = NewService(t.TempDir(), token)
	r.dst.syncs.peers, r.dst.syncs.token = peers.URL, "peer-token"
	r.dst.syncs.Start()
	t.Cleanup(func() {
		r.dst.syncs.Stop()
		r.src.Load().watches.Close()
	})
	return r
}

// forward plays the device program: /d/<device>/files/<rest> reaches the
// source's /svc/files/<rest>.
func (r *syncRig) forward(w http.ResponseWriter, q *http.Request) {
	if q.Header.Get("X-AnyPath-Token") != "peer-token" {
		http.Error(w, `{"error":"凭据无效"}`, 401)
		return
	}
	if r.offline.Load() {
		w.WriteHeader(502)
		w.Write([]byte(`{"error":"对方设备不在线"}`))
		return
	}
	rest, ok := strings.CutPrefix(q.URL.Path, "/d/"+srcDevice+"/files/")
	if !ok {
		http.Error(w, "wrong path "+q.URL.Path, 404)
		return
	}
	out := q.Clone(q.Context())
	out.URL.Path = "/svc/files/" + rest
	out.URL.RawPath = ""
	out.RequestURI = ""
	out.Header.Set("X-AnyPath-Token", token)
	if q.URL.RawQuery == "" {
		r.mu.Lock()
		r.gets = append(r.gets, rest+" "+q.Header.Get("Range"))
		limit, cut := r.cut[rest]
		delete(r.cut, rest)
		hold := r.slow[rest]
		r.mu.Unlock()
		if hold != nil {
			select {
			case <-hold:
			case <-q.Context().Done():
				return
			}
		}
		if cut {
			// The connection breaks after limit bytes.
			rec := httptest.NewRecorder()
			r.src.Load().ServeHTTP(rec, out)
			for k, v := range rec.Header() {
				w.Header()[k] = v
			}
			w.WriteHeader(rec.Code)
			w.Write(rec.Body.Bytes()[:limit])
			panic(http.ErrAbortHandler)
		}
	}
	r.src.Load().ServeHTTP(w, out)
}

func (r *syncRig) downloads(p string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []string
	for _, g := range r.gets {
		if strings.HasPrefix(g, "v1/照片/"+p+" ") {
			out = append(out, g)
		}
	}
	return out
}

func (r *syncRig) add(path string) SyncView {
	r.t.Helper()
	task, err := r.dst.syncs.Add(SyncTask{Device: srcDevice, DeviceName: "Mini", Share: "照片", Path: path, Local: r.local})
	if err != nil {
		r.t.Fatal(err)
	}
	return r.view(task.ID)
}

func (r *syncRig) view(id string) SyncView {
	for _, v := range r.dst.syncs.List() {
		if v.ID == id {
			return v
		}
	}
	r.t.Fatalf("no task %s", id)
	return SyncView{}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("timed out: " + what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func content(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return "<" + err.Error() + ">"
	}
	return string(b)
}

func old(t *testing.T, p string) time.Time {
	when := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
	if err := os.Chtimes(p, when, when); err != nil {
		t.Fatal(err)
	}
	return when
}

// put writes a file at the source, an hour old (settled).
func (r *syncRig) put(rel, body string) time.Time {
	p := filepath.Join(r.srcDir, filepath.FromSlash(rel))
	write(r.t, p, body)
	return old(r.t, p)
}

func (r *syncRig) synced(id string) {
	r.t.Helper()
	eventually(r.t, "synced", func() bool {
		v := r.view(id)
		return v.State == "idle" && v.Last > 0
	})
}

func (r *syncRig) at(rel string) string { return filepath.Join(r.local, filepath.FromSlash(rel)) }

func TestSyncFirst(t *testing.T) {
	r := newSyncRig(t)
	when := r.put("a.txt", "A")
	r.put("子/b.txt", "BB")
	r.put("same.txt", "same")
	r.put("diff.txt", "theirs")
	os.MkdirAll(filepath.Join(r.srcDir, "空"), 0o755)
	write(t, filepath.Join(r.srcDir, ".DS_Store"), "x")
	write(t, r.at("same.txt"), "same")
	st, _ := os.Stat(filepath.Join(r.srcDir, "same.txt"))
	os.Chtimes(r.at("same.txt"), st.ModTime(), st.ModTime())
	write(t, r.at("diff.txt"), "mine!")
	write(t, r.at("mine.txt"), "only here")

	v := r.add("")
	r.synced(v.ID)
	if content(r.at("a.txt")) != "A" || content(r.at("子/b.txt")) != "BB" {
		t.Fatal("files not synced")
	}
	if fi, _ := os.Stat(r.at("a.txt")); !fi.ModTime().Equal(when) {
		t.Fatalf("modified time %v, want %v", fi.ModTime(), when)
	}
	if fi, err := os.Stat(r.at("空")); err != nil || !fi.IsDir() {
		t.Fatal("empty folder not created")
	}
	if _, err := os.Stat(r.at(".DS_Store")); err == nil {
		t.Fatal("system file synced")
	}
	if len(r.downloads("same.txt")) != 0 {
		t.Fatal("identical file downloaded again")
	}
	if content(r.at("diff.txt")) != "mine!" || content(r.at("mine.txt")) != "only here" {
		t.Fatal("local files changed")
	}
	v = r.view(v.ID)
	if len(v.Conflicts) != 1 || v.Conflicts[0].Path != "diff.txt" || v.Conflicts[0].Kind != "exists" {
		t.Fatalf("conflicts: %+v", v.Conflicts)
	}
	if v.Source != "Mini / 照片" {
		t.Fatalf("source %q", v.Source)
	}
	if _, err := os.Stat(r.at(partDir)); err == nil {
		t.Fatal("download folder left behind")
	}
}

func TestSyncChanges(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	r.put("big.bin", strings.Repeat("x", 100000))
	r.put("d/b.txt", "B")
	r.put("keep/k.txt", "K")
	v := r.add("")
	r.synced(v.ID)
	write(t, r.at("mine.txt"), "local only")

	r.put("new.txt", "new")
	r.put("a.txt", "A2")
	os.MkdirAll(filepath.Join(r.srcDir, "moved"), 0o755)
	os.Rename(filepath.Join(r.srcDir, "big.bin"), filepath.Join(r.srcDir, "moved/big.bin"))
	os.Remove(filepath.Join(r.srcDir, "d/b.txt"))
	eventually(t, "changes", func() bool {
		_, gone := os.Stat(r.at("d/b.txt"))
		return content(r.at("new.txt")) == "new" && content(r.at("a.txt")) == "A2" &&
			content(r.at("moved/big.bin")) == strings.Repeat("x", 100000) && gone != nil
	})
	if n := len(r.downloads("moved/big.bin")); n != 0 {
		t.Fatalf("renamed file downloaded %d times", n)
	}
	if _, err := os.Stat(r.at("big.bin")); err == nil {
		t.Fatal("old name left")
	}
	// Deleted at the source: in the trash of the sync folder, restorable.
	var item TrashItem
	for _, it := range r.dst.Trash() {
		if it.Path == "d/b.txt" {
			item = it
		}
	}
	if item.ID == "" || item.Sync != v.ID {
		t.Fatalf("trash: %+v", r.dst.Trash())
	}
	if err := r.dst.Restore(item.ID); err != nil || content(r.at("d/b.txt")) != "B" {
		t.Fatalf("restore: %v", err)
	}
	if content(r.at("mine.txt")) != "local only" {
		t.Fatal("local file touched")
	}
	// Deleted here by mistake: it comes back.
	os.Remove(r.at("keep/k.txt"))
	r.dst.syncs.Check(v.ID)
	eventually(t, "restored", func() bool { return content(r.at("keep/k.txt")) == "K" })
}

func TestSyncDeletedFolder(t *testing.T) {
	r := newSyncRig(t)
	r.put("d/1.txt", "1")
	r.put("d/sub/2.txt", "2")
	r.put("e/3.txt", "3")
	r.put("e/4.txt", "4")
	v := r.add("")
	r.synced(v.ID)
	write(t, r.at("e/mine.txt"), "mine")
	os.RemoveAll(filepath.Join(r.srcDir, "d"))
	os.RemoveAll(filepath.Join(r.srcDir, "e"))
	eventually(t, "deleted", func() bool {
		_, d := os.Stat(r.at("d"))
		_, e3 := os.Stat(r.at("e/3.txt"))
		return d != nil && e3 != nil
	})
	var paths []string
	for _, it := range r.dst.Trash() {
		paths = append(paths, it.Path)
	}
	slices.Sort(paths)
	// d went as one, e kept the local file.
	if !slices.Equal(paths, []string{"d", "e/3.txt", "e/4.txt"}) {
		t.Fatalf("trash %v", paths)
	}
	if content(r.at("e/mine.txt")) != "mine" {
		t.Fatal("local file in deleted folder touched")
	}
}

func TestSyncConflict(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	r.put("c.txt", "C")
	r.put("del.txt", "D")
	v := r.add("")
	r.synced(v.ID)
	for _, p := range []string{"a.txt", "c.txt", "del.txt"} {
		write(t, r.at(p), "mine "+p)
	}
	// Only changed here: nothing to do.
	r.dst.syncs.Check(v.ID)
	r.synced(v.ID)
	if len(r.view(v.ID).Conflicts) != 0 {
		t.Fatal("local change alone is no conflict")
	}
	r.put("a.txt", "A2")
	r.put("c.txt", "C2")
	os.Remove(filepath.Join(r.srcDir, "del.txt"))
	eventually(t, "conflicts", func() bool { return len(r.view(v.ID).Conflicts) == 3 })
	kinds := map[string]string{}
	for _, c := range r.view(v.ID).Conflicts {
		kinds[c.Path] = c.Kind
	}
	if kinds["a.txt"] != "modified" || kinds["del.txt"] != "deleted" {
		t.Fatalf("kinds %v", kinds)
	}
	for _, p := range []string{"a.txt", "c.txt", "del.txt"} {
		if content(r.at(p)) != "mine "+p {
			t.Fatalf("%s overwritten", p)
		}
	}
	// Theirs: the local version goes to the trash first.
	if err := r.dst.syncs.Resolve(v.ID, "a.txt", "remote"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "theirs", func() bool { return content(r.at("a.txt")) == "A2" })
	found := false
	for _, it := range r.dst.Trash() {
		found = found || it.Path == "a.txt"
	}
	if !found {
		t.Fatal("local version not in trash")
	}
	// Mine: no question until they change it again.
	if err := r.dst.syncs.Resolve(v.ID, "c.txt", "local"); err != nil {
		t.Fatal(err)
	}
	r.dst.syncs.Resolve(v.ID, "del.txt", "local")
	eventually(t, "resolved", func() bool { return len(r.view(v.ID).Conflicts) == 0 })
	r.dst.syncs.Check(v.ID)
	r.synced(v.ID)
	if len(r.view(v.ID).Conflicts) != 0 || content(r.at("c.txt")) != "mine c.txt" || content(r.at("del.txt")) != "mine del.txt" {
		t.Fatal("kept files asked again or changed")
	}
	r.put("c.txt", "C3")
	eventually(t, "asked again", func() bool { return len(r.view(v.ID).Conflicts) == 1 })
	if content(r.at("c.txt")) != "mine c.txt" {
		t.Fatal("kept file overwritten")
	}
	if err := r.dst.syncs.Resolve(v.ID, "nope.txt", "remote"); err == nil {
		t.Fatal("resolved unknown conflict")
	}
}

func TestSyncStable(t *testing.T) {
	r := newSyncRig(t)
	v := r.add("")
	r.synced(v.ID)
	var seen []string
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				if b, err := os.ReadFile(r.at("growing.txt")); err == nil {
					seen = append(seen, string(b))
				}
			}
		}
	}()
	p := filepath.Join(r.srcDir, "growing.txt")
	write(t, p, "half")
	time.Sleep(150 * time.Millisecond)
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(" and the rest")
	f.Close()
	eventually(t, "complete", func() bool { return content(r.at("growing.txt")) == "half and the rest" })
	close(stop)
	<-done
	for _, s := range seen {
		if s != "half and the rest" {
			t.Fatalf("saw %q", s)
		}
	}
}

func TestSyncOfflineAndResume(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	v := r.add("")
	r.synced(v.ID)
	r.offline.Store(true)
	eventually(t, "offline", func() bool { return r.view(v.ID).State == "offline" })
	if m := r.view(v.ID).Message; !strings.Contains(m, "对方设备不在线") {
		t.Fatalf("message %q", m)
	}
	big := strings.Repeat("0123456789", 200000)
	r.put("big.bin", big)
	r.mu.Lock()
	r.cut["v1/照片/big.bin"] = 700000
	r.mu.Unlock()
	r.offline.Store(false)
	eventually(t, "resumed", func() bool { return content(r.at("big.bin")) == big })
	gets := r.downloads("big.bin")
	if len(gets) != 2 || !strings.HasSuffix(gets[1], " bytes=700000-") {
		t.Fatalf("downloads %v", gets)
	}
}

func TestSyncSpace(t *testing.T) {
	r := newSyncRig(t)
	var free atomic.Int64
	free.Store(1 << 40)
	saved := available
	available = func(string) (int64, error) { return free.Load(), nil }
	t.Cleanup(func() { available = saved })
	v := r.add("")
	r.synced(v.ID)
	free.Store(keepFree + 10)
	r.put("big.bin", strings.Repeat("x", 1000))
	eventually(t, "space", func() bool { return r.view(v.ID).State == "space" })
	if m := r.view(v.ID).Message; !strings.Contains(m, "空间不足") {
		t.Fatalf("message %q", m)
	}
	if _, err := os.Stat(r.at("big.bin")); err == nil {
		t.Fatal("written without space")
	}
	free.Store(1 << 40)
	eventually(t, "continued", func() bool { return content(r.at("big.bin")) == strings.Repeat("x", 1000) })
}

func TestSyncNames(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the source needs a file system that takes a:b.txt and names differing in case")
	}
	saved := syncOS
	syncOS = "windows"
	t.Cleanup(func() { syncOS = saved })
	r := newSyncRig(t)
	r.put("a:b.txt", "bad")
	r.put("Case.txt", "1")
	r.put("case.txt", "2")
	r.put("ok.txt", "ok")
	v := r.add("")
	r.synced(v.ID)
	v = r.view(v.ID)
	reasons := map[string]string{}
	for _, s := range v.Skipped {
		reasons[s.Path] = s.Reason
	}
	if reasons["a:b.txt"] != "文件名在本机无效" || !strings.Contains(reasons["case.txt"], "大小写") || len(reasons) != 2 {
		t.Fatalf("skipped %v", v.Skipped)
	}
	if content(r.at("ok.txt")) != "ok" || content(r.at("Case.txt")) != "1" {
		t.Fatal("other files not synced")
	}
}

func TestSyncSourceRestart(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	v := r.add("")
	r.synced(v.ID)
	// The source program restarts: its cursors mean nothing any more, and
	// what changed in between has no event.
	r.offline.Store(true)
	old := r.src.Load()
	old.watches.Close()
	r.put("while.txt", "W")
	next := NewService(r.srcData, token)
	r.src.Store(next)
	t.Cleanup(next.watches.Close)
	r.offline.Store(false)
	eventually(t, "caught up", func() bool { return content(r.at("while.txt")) == "W" })
}

func TestSyncShareStopped(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	v := r.add("")
	r.synced(v.ID)
	r.src.Load().store.Save(nil)
	r.dst.syncs.Check(v.ID)
	eventually(t, "stopped", func() bool { return r.view(v.ID).Message == "对方已停止共享「照片」" })
	if content(r.at("a.txt")) != "A" {
		t.Fatal("local file touched")
	}
}

func TestSyncPoll(t *testing.T) {
	start := startWatch
	startWatch = func(string, func(string), func(error)) (func(), error) { return nil, errors.New("监听数量不够") }
	t.Cleanup(func() { startWatch = start })
	r := newSyncRig(t)
	v := r.add("")
	r.synced(v.ID)
	if p := r.view(v.ID).Poll; p != "监听数量不够" {
		t.Fatalf("poll %q", p)
	}
	r.put("later.txt", "L")
	eventually(t, "polled", func() bool { return content(r.at("later.txt")) == "L" })
}

func TestSyncSubfolder(t *testing.T) {
	r := newSyncRig(t)
	r.put("外.txt", "out")
	r.put("2024/内.txt", "in")
	v := r.add("2024")
	r.synced(v.ID)
	if content(r.at("内.txt")) != "in" {
		t.Fatal("subfolder not synced")
	}
	if _, err := os.Stat(r.at("外.txt")); err == nil {
		t.Fatal("outside file synced")
	}
	if r.view(v.ID).Source != "Mini / 照片 / 2024" {
		t.Fatalf("source %q", r.view(v.ID).Source)
	}
}

func TestSyncManage(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	v := r.add("")
	r.synced(v.ID)
	for _, bad := range []SyncTask{
		{Device: srcDevice, Share: "照片", Local: filepath.Join(r.local, "inner")},
		{Device: srcDevice, Share: "照片", Local: filepath.Dir(r.local)},
		{Device: srcDevice, Share: "照片", Local: "relative"},
		{Device: "nope", Share: "照片", Local: t.TempDir()},
		{Device: srcDevice, Share: "", Local: t.TempDir()},
		{Device: srcDevice, Share: "照片", Local: filepath.Join(t.TempDir(), ".anypath-trash")},
	} {
		if _, err := r.dst.syncs.Add(bad); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	if _, err := r.dst.syncs.Add(SyncTask{Device: srcDevice, Share: "照片", Local: filepath.Join(r.local, "inner")}); err == nil || !strings.Contains(err.Error(), "Mini / 照片") {
		t.Fatalf("overlap message: %v", err)
	}
	if err := r.dst.syncs.Pause(v.ID, true); err != nil || r.view(v.ID).State != "paused" {
		t.Fatal("pause")
	}
	r.put("b.txt", "B")
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(r.at("b.txt")); err == nil {
		t.Fatal("synced while paused")
	}
	r.dst.syncs.Pause(v.ID, false)
	eventually(t, "resumed", func() bool { return content(r.at("b.txt")) == "B" })
	if err := r.dst.syncs.Remove(v.ID); err != nil {
		t.Fatal(err)
	}
	if len(r.dst.syncs.List()) != 0 || content(r.at("a.txt")) != "A" {
		t.Fatal("remove")
	}
	if _, err := os.Stat(filepath.Join(r.dst.syncs.dir, v.ID+".json")); err == nil {
		t.Fatal("state left")
	}
}

func TestSyncLocalAPI(t *testing.T) {
	r := newSyncRig(t)
	r.put("a.txt", "A")
	srv := httptest.NewServer(r.dst)
	t.Cleanup(srv.Close)
	call := func(method, path string, body any) (int, []byte) {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, srv.URL+path, bytes.NewReader(b))
		req.Header.Set("X-AnyPath-Token", token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		buf.ReadFrom(resp.Body)
		return resp.StatusCode, buf.Bytes()
	}
	code, body := call("POST", "/local/sync", map[string]string{"device": srcDevice, "deviceName": "Mini", "share": "照片", "path": "", "local": r.local})
	var task SyncTask
	if code != 200 || json.Unmarshal(body, &task) != nil || task.ID == "" {
		t.Fatalf("add: %d %s", code, body)
	}
	r.synced(task.ID)
	code, body = call("GET", "/local/sync", nil)
	var list struct {
		Peers bool       `json:"peers"`
		Tasks []SyncView `json:"tasks"`
	}
	if code != 200 || json.Unmarshal(body, &list) != nil || !list.Peers || len(list.Tasks) != 1 || list.Tasks[0].State != "idle" {
		t.Fatalf("list: %d %s", code, body)
	}
	if code, _ := call("POST", "/local/sync/"+task.ID+"/pause", nil); code != 200 || r.view(task.ID).State != "paused" {
		t.Fatal("pause")
	}
	if code, _ := call("POST", "/local/sync/"+task.ID+"/resume", nil); code != 200 {
		t.Fatal("resume")
	}
	if code, _ := call("POST", "/local/sync/"+task.ID+"/check", nil); code != 200 {
		t.Fatal("check")
	}
	if code, body := call("POST", "/local/sync/"+task.ID+"/resolve", map[string]string{"path": "x", "use": "remote"}); code != 400 {
		t.Fatalf("resolve unknown: %d %s", code, body)
	}
	if code, body := call("POST", "/local/sync", map[string]string{"device": srcDevice, "share": "照片", "local": r.local}); code != 400 || !strings.Contains(string(body), "重叠") {
		t.Fatalf("overlap: %d %s", code, body)
	}
	if code, _ := call("DELETE", "/local/sync/"+task.ID, nil); code != 200 || len(r.dst.syncs.List()) != 0 {
		t.Fatal("delete")
	}
	if code, _ := call("DELETE", "/local/sync/nope", nil); code != 404 {
		t.Fatal("delete unknown")
	}
}

func TestSyncCommand(t *testing.T) {
	s := NewService(t.TempDir(), "")
	local := t.TempDir()
	var out bytes.Buffer
	if err := command(s, []string{"sync", "add", srcDevice, "照片/2024", local}, &out); err != nil {
		t.Fatal(err)
	}
	tasks := s.syncs.tasks.List()
	if len(tasks) != 1 || tasks[0].Share != "照片" || tasks[0].Path != "2024" || tasks[0].Local != local {
		t.Fatalf("tasks %+v", tasks)
	}
	id := tasks[0].ID
	out.Reset()
	command(s, []string{"sync", "list"}, &out)
	if !strings.Contains(out.String(), id) || !strings.Contains(out.String(), local) {
		t.Fatalf("list: %s", out.String())
	}
	if err := command(s, []string{"sync", "pause", id}, &out); err != nil || !s.syncs.tasks.List()[0].Paused {
		t.Fatal("pause")
	}
	if err := command(s, []string{"sync", "resume", id}, &out); err != nil || s.syncs.tasks.List()[0].Paused {
		t.Fatal("resume")
	}
	if err := command(s, []string{"sync", "remove", id}, &out); err != nil || len(s.syncs.tasks.List()) != 0 {
		t.Fatal("remove")
	}
	if err := command(s, []string{"sync", "remove", id}, &out); err == nil {
		t.Fatal("removed twice")
	}
	if err := command(s, []string{"sync", "add", "bad", "照片", local}, &out); err == nil {
		t.Fatal("bad device accepted")
	}
}

// A small change does not wait for large downloads (openspec files-sync,
// 接近实时).
func TestSyncNotStuckBehindLarge(t *testing.T) {
	r := newSyncRig(t)
	hold := make(chan struct{})
	r.mu.Lock()
	for i := range 4 {
		name := "大" + string(rune('0'+i)) + ".bin"
		r.put(name, strings.Repeat("x", 20<<20+i))
		r.slow["v1/照片/"+name] = hold
	}
	r.mu.Unlock()
	v := r.add("")
	eventually(t, "large downloads running", func() bool { return len(r.view(v.ID).Current) == syncParallel })
	r.put("小.txt", "small")
	eventually(t, "small file", func() bool { return content(r.at("小.txt")) == "small" })
	if fi, err := os.Stat(r.at("大0.bin")); err == nil {
		t.Fatalf("large file already done: %d", fi.Size())
	}
	if v := r.view(v.ID); v.State != "syncing" || v.Pending != 4 {
		t.Fatalf("while large ones run: %s, %d pending", v.State, v.Pending)
	}
	close(hold)
	r.synced(v.ID)
	if fi, err := os.Stat(r.at("大3.bin")); err != nil || fi.Size() != 20<<20+3 {
		t.Fatal("large files not synced")
	}
}

// A newer version replaces the download of the older one.
func TestSyncNewerVersionReplaces(t *testing.T) {
	r := newSyncRig(t)
	v := r.add("")
	r.synced(v.ID)
	hold := make(chan struct{})
	r.mu.Lock()
	r.slow["v1/照片/doc.txt"] = hold
	r.mu.Unlock()
	r.put("doc.txt", "first")
	eventually(t, "running", func() bool { return len(r.view(v.ID).Current) == 1 })
	r.mu.Lock()
	delete(r.slow, "v1/照片/doc.txt")
	r.mu.Unlock()
	p := filepath.Join(r.srcDir, "doc.txt")
	write(t, p, "second version")
	when := time.Now().Add(-30 * time.Minute)
	os.Chtimes(p, when, when)
	eventually(t, "second", func() bool { return content(r.at("doc.txt")) == "second version" })
	close(hold)
	r.synced(v.ID)
	if content(r.at("doc.txt")) != "second version" || len(r.view(v.ID).Conflicts) != 0 {
		t.Fatalf("older version won: %q %+v", content(r.at("doc.txt")), r.view(v.ID).Conflicts)
	}
}

// A worker that ran out of work is started again for a new file while
// others still download large ones.
func TestSyncFreeSlotTakesNewFile(t *testing.T) {
	r := newSyncRig(t)
	hold := make(chan struct{})
	t.Cleanup(func() { close(hold) })
	r.mu.Lock()
	for _, name := range []string{"大a.bin", "大b.bin"} {
		r.put(name, strings.Repeat("x", 1<<20))
		r.slow["v1/照片/"+name] = hold
	}
	r.mu.Unlock()
	r.put("先.txt", "first")
	v := r.add("")
	eventually(t, "first small file", func() bool { return content(r.at("先.txt")) == "first" })
	eventually(t, "two running", func() bool { return len(r.view(v.ID).Current) == 2 })
	r.put("后.txt", "later")
	eventually(t, "later small file", func() bool { return content(r.at("后.txt")) == "later" })
}
