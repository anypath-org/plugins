package main

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

// One-way sync from a share on another device into a folder here
// (openspec files-sync, design decisions 5 to 7).

var (
	syncStable   = 2 * time.Second  // a file changed this recently may still be written
	syncRetry    = 5 * time.Second  // first wait after a failure, doubling
	syncFull     = 30 * time.Minute // compare everything this often
	syncPollUnit = time.Second      // the source's "poll" answer counts these
	syncOS       = runtime.GOOS
	available    = diskFree
)

const (
	partDir      = ".anypath-download" // unfinished downloads, in the sync folder
	syncParallel = 3
	keepFree     = 256 << 20
	syncPaths    = 50 // more changed paths than this: compare everything
)

// syncRec is what a task knows about one synced file: the source's size
// and time when it was synced, and the local file's right after writing.
type syncRec struct {
	Size  int64 `json:"size"`
	Mod   int64 `json:"mod"`
	LSize int64 `json:"lsize"`
	LMod  int64 `json:"lmod"`
	// Keep: the user kept the local version; ask again when the source
	// changes.
	Keep bool `json:"keep,omitempty"`
}

// SyncConflict is a file changed here that the source changed or deleted
// too (or that was here before the first sync).
type SyncConflict struct {
	Path string `json:"path"`
	Kind string `json:"kind"` // "modified", "deleted" or "exists"
	Size int64  `json:"size"` // the source's version
	Mod  int64  `json:"mod"`
}

type SyncSkip struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// syncState is <data>/sync/<task>.json.
type syncState struct {
	Files     map[string]*syncRec      `json:"files"`
	Dirs      map[string]bool          `json:"dirs"`
	Conflicts map[string]*SyncConflict `json:"conflicts"`
	Skipped   map[string]string        `json:"skipped"`
	Last      int64                    `json:"last"`
}

func loadSyncState(file string) *syncState {
	st := &syncState{}
	if b, err := os.ReadFile(file); err == nil {
		json.Unmarshal(b, st)
	}
	if st.Files == nil {
		st.Files = map[string]*syncRec{}
	}
	if st.Dirs == nil {
		st.Dirs = map[string]bool{}
	}
	if st.Conflicts == nil {
		st.Conflicts = map[string]*SyncConflict{}
	}
	if st.Skipped == nil {
		st.Skipped = map[string]string{}
	}
	return st
}

// SyncView is a task with what it is doing, for the settings view.
type SyncView struct {
	SyncTask
	Source    string         `json:"source"`
	State     string         `json:"state"` // syncing, idle, offline, space, error, paused
	Message   string         `json:"message,omitempty"`
	Poll      string         `json:"poll,omitempty"` // why the source cannot report changes
	Pending   int            `json:"pending"`
	Bytes     int64          `json:"bytes"`
	Got       int64          `json:"got"`
	Current   []string       `json:"current,omitempty"`
	Last      int64          `json:"last"`
	Conflicts []SyncConflict `json:"conflicts"`
	Skipped   []SyncSkip     `json:"skipped"`
}

type syncManager struct {
	dir   string // <data>/sync
	tasks *syncTasks
	peers string // ANYPATH_PEERS, "" on clients without it
	token string
	now   func() time.Time

	mu      sync.Mutex
	workers map[string]*syncWorker
	started bool
	stop    chan struct{}
	done    chan struct{}
}

func newSyncManager(data string) *syncManager {
	dir := filepath.Join(data, "sync")
	return &syncManager{dir: dir, tasks: &syncTasks{file: filepath.Join(dir, "tasks.json")}, now: time.Now, workers: map[string]*syncWorker{}}
}

// Start runs the tasks and follows changes of the task list.
func (m *syncManager) Start() {
	m.mu.Lock()
	if m.started {
		m.mu.Unlock()
		return
	}
	m.started = true
	m.stop, m.done = make(chan struct{}), make(chan struct{})
	m.mu.Unlock()
	go func() {
		defer close(m.done)
		for {
			m.refresh()
			select {
			case <-m.stop:
				return
			case <-time.After(2 * time.Second):
			}
		}
	}()
}

func (m *syncManager) Stop() {
	m.mu.Lock()
	if !m.started {
		m.mu.Unlock()
		return
	}
	m.started = false
	close(m.stop)
	m.mu.Unlock()
	<-m.done
	m.mu.Lock()
	workers := m.workers
	m.workers = map[string]*syncWorker{}
	m.mu.Unlock()
	for _, w := range workers {
		w.end()
	}
}

// refresh starts and stops workers to match the task list.
func (m *syncManager) refresh() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.started || m.peers == "" {
		return
	}
	want := map[string]SyncTask{}
	for _, t := range m.tasks.List() {
		if !t.Paused {
			want[t.ID] = t
		}
	}
	for id, w := range m.workers {
		if t, ok := want[id]; !ok || t != w.task {
			w.end()
			delete(m.workers, id)
		}
	}
	for id, t := range want {
		if m.workers[id] == nil {
			m.workers[id] = m.startWorker(t)
		}
	}
}

func (m *syncManager) find(id string) (SyncTask, bool) {
	for _, t := range m.tasks.List() {
		if t.ID == id {
			return t, true
		}
	}
	return SyncTask{}, false
}

func (m *syncManager) worker(id string) *syncWorker {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.workers[id]
}

func (m *syncManager) Add(t SyncTask) (SyncTask, error) {
	err := m.tasks.change(func(list []SyncTask) ([]SyncTask, error) {
		var err error
		t, err = prepare(t, list, m.now())
		return append(list, t), err
	})
	if err != nil {
		return t, err
	}
	m.refresh()
	return t, nil
}

func (m *syncManager) Pause(id string, pause bool) error {
	err := m.tasks.change(func(list []SyncTask) ([]SyncTask, error) {
		for i := range list {
			if list[i].ID == id {
				list[i].Paused = pause
				return list, nil
			}
		}
		return nil, errNoTask
	})
	if err == nil {
		m.refresh()
	}
	return err
}

// Remove ends a task. The files stay, so does the task's trash folder.
func (m *syncManager) Remove(id string) error {
	var gone SyncTask
	err := m.tasks.change(func(list []SyncTask) ([]SyncTask, error) {
		for i := range list {
			if list[i].ID == id {
				gone = list[i]
				return slices.Delete(list, i, i+1), nil
			}
		}
		return nil, errNoTask
	})
	if err != nil {
		return err
	}
	m.refresh()
	os.Remove(filepath.Join(m.dir, id+".json"))
	os.RemoveAll(filepath.Join(gone.Local, partDir))
	return nil
}

// Check compares everything now.
func (m *syncManager) Check(id string) error {
	w := m.worker(id)
	if w == nil {
		if _, ok := m.find(id); ok {
			return nil // paused
		}
		return errNoTask
	}
	w.mu.Lock()
	w.full = true
	if w.online {
		w.state = "syncing"
	}
	w.mu.Unlock()
	w.kick()
	return nil
}

var errNoConflict = errors.New("没有这个冲突")

// Resolve settles a conflict: use "remote" takes the source's version (the
// local file goes to the trash), "local" keeps this one.
func (m *syncManager) Resolve(id, p, use string) error {
	w := m.worker(id)
	if w == nil {
		return errNoTask
	}
	return w.resolve(p, use)
}

func (m *syncManager) List() []SyncView {
	out := []SyncView{}
	for _, t := range m.tasks.List() {
		v := SyncView{SyncTask: t, Source: t.Source(), State: "paused", Conflicts: []SyncConflict{}, Skipped: []SyncSkip{}}
		if w := m.worker(t.ID); w != nil {
			v = w.view()
		} else if !t.Paused {
			v.State, v.Message = "error", "本机 AnyPath 版本过旧，请更新后再同步"
			if m.peers != "" {
				v.State, v.Message = "syncing", ""
			}
		}
		out = append(out, v)
	}
	return out
}

// syncWorker runs one task: a watcher keeps a change request open at the
// source, the loop compares and downloads.
type syncWorker struct {
	m    *syncManager
	task SyncTask
	peer *peer
	file string

	ctx    context.Context
	cancel func()
	done   chan struct{} // the loop ended
	quiet  chan struct{} // the watcher ended
	wake   chan struct{}

	st   *syncState // only the loop and resolve touch it, under stMu
	stMu sync.Mutex

	mu      sync.Mutex
	online  bool
	full    bool
	pending map[string]bool
	later   map[string]time.Time // waiting for a file to settle
	seen    map[string][3]int64  // size, time, when first seen
	due     time.Time            // next full comparison
	fails   int
	state   string
	message string
	poll    string
	view0   SyncView // conflicts, skipped and last, after each pass

	// Downloads go on while further changes are compared: a queue,
	// smallest first, and what runs, by path.
	queue    []syncJob
	running  map[string]*runningJob
	workers  int
	express  bool  // the extra worker for small files runs
	failures int   // downloads that failed since the queue was last empty
	failure  error // the first of them
	space    error // the disk is full: no more downloads until the next comparison
	passErr  error // the last comparison failed
	bytes    int64
	got      int64
}

type runningJob struct {
	job    syncJob
	cancel func()
}

func (m *syncManager) startWorker(t SyncTask) *syncWorker {
	ctx, cancel := context.WithCancel(context.Background())
	w := &syncWorker{m: m, task: t, peer: newPeer(m.peers, m.token, t), file: filepath.Join(m.dir, t.ID+".json"),
		ctx: ctx, cancel: cancel, done: make(chan struct{}), quiet: make(chan struct{}), wake: make(chan struct{}, 1),
		pending: map[string]bool{}, later: map[string]time.Time{}, seen: map[string][3]int64{}, state: "syncing",
		running: map[string]*runningJob{}}
	w.st = loadSyncState(w.file)
	w.publish()
	go w.watcher()
	go w.loop()
	return w
}

func (w *syncWorker) end() {
	w.cancel()
	<-w.done
	<-w.quiet
}

func (w *syncWorker) kick() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *syncWorker) view() SyncView {
	w.mu.Lock()
	defer w.mu.Unlock()
	v := w.view0
	v.SyncTask, v.Source = w.task, w.task.Source()
	v.State, v.Message, v.Poll = w.state, w.message, w.poll
	v.Pending, v.Bytes, v.Got = len(w.queue)+len(w.running), w.bytes, w.got
	for p := range w.running {
		v.Current = append(v.Current, p)
	}
	slices.Sort(v.Current)
	return v
}

// publish copies conflicts and skipped files for view. The caller holds
// stMu or is the only user of st.
func (w *syncWorker) publish() {
	v := SyncView{Last: w.st.Last, Conflicts: []SyncConflict{}, Skipped: []SyncSkip{}}
	for _, c := range w.st.Conflicts {
		v.Conflicts = append(v.Conflicts, *c)
	}
	for p, r := range w.st.Skipped {
		v.Skipped = append(v.Skipped, SyncSkip{p, r})
	}
	slices.SortFunc(v.Conflicts, func(a, b SyncConflict) int { return strings.Compare(a.Path, b.Path) })
	slices.SortFunc(v.Skipped, func(a, b SyncSkip) int { return strings.Compare(a.Path, b.Path) })
	w.mu.Lock()
	w.view0 = v
	w.mu.Unlock()
}

func (w *syncWorker) save() {
	b, _ := json.Marshal(w.st)
	os.MkdirAll(filepath.Dir(w.file), 0o700)
	tmp := w.file + ".tmp"
	if os.WriteFile(tmp, b, 0o600) == nil {
		os.Rename(tmp, w.file)
	}
}

func (w *syncWorker) sleep(d time.Duration) bool {
	select {
	case <-w.ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

func backoff(fails int) time.Duration { return syncRetry << min(fails, 5) }

// watcher keeps asking the source for changes and queues them.
func (w *syncWorker) watcher() {
	defer close(w.quiet)
	cursor, fails := "", 0
	for w.ctx.Err() == nil {
		a, err := w.peer.watch(w.ctx, w.task.Path, cursor)
		if err != nil {
			if w.ctx.Err() != nil {
				return
			}
			w.failed(err, true)
			cursor = ""
			fails++
			w.sleep(backoff(fails - 1))
			continue
		}
		fails = 0
		first := cursor == ""
		cursor = a.Cursor
		w.mu.Lock()
		wasOnline := w.online
		w.online = true
		w.poll = a.Reason
		if !wasOnline && w.state == "offline" {
			w.state, w.message = "syncing", ""
		}
		switch {
		case a.Poll > 0 || first || a.Reset || slices.Contains(a.Paths, ""):
			w.full = true
		default:
			for _, p := range a.Paths {
				w.pending[p] = true
			}
		}
		w.mu.Unlock()
		w.kick()
		if a.Poll > 0 {
			cursor = ""
			w.sleep(time.Duration(a.Poll) * syncPollUnit)
		}
	}
}

// failed shows why the source cannot be used right now. Only the watcher
// decides that the source is gone; it notices when it is back.
func (w *syncWorker) failed(err error, watcher bool) {
	state, msg := "error", err.Error()
	switch {
	case errors.Is(err, errSpace):
		state = "space"
	case isOffline(err):
		state = "offline"
	case isMissing(err):
		msg = "对方的文件夹已不存在：" + strings.TrimPrefix(w.task.Source(), w.task.DeviceName+" / ")
		ctx, cancel := context.WithTimeout(w.ctx, 30*time.Second)
		names, lerr := w.peer.shares(ctx)
		cancel()
		if lerr == nil && !slices.Contains(names, w.task.Share) {
			msg = "对方已停止共享「" + w.task.Share + "」"
		}
	}
	w.mu.Lock()
	w.state, w.message = state, msg
	if watcher {
		w.online = false
	}
	w.mu.Unlock()
}

func (w *syncWorker) loop() {
	defer close(w.done)
	defer func() {
		w.stMu.Lock()
		w.save()
		w.stMu.Unlock()
	}()
	for {
		w.mu.Lock()
		next := w.due
		for _, at := range w.later {
			if next.IsZero() || at.Before(next) {
				next = at
			}
		}
		w.mu.Unlock()
		var timer <-chan time.Time
		var t *time.Timer
		if !next.IsZero() {
			t = time.NewTimer(max(time.Until(next), 0))
			timer = t.C
		}
		select {
		case <-w.ctx.Done():
			return
		case <-w.wake:
		case <-timer:
		}
		if t != nil {
			t.Stop()
		}
		now := time.Now()
		w.mu.Lock()
		if !w.due.IsZero() && !now.Before(w.due) {
			w.full, w.due = true, time.Time{}
		}
		for p, at := range w.later {
			if !now.Before(at) {
				w.pending[p] = true
				delete(w.later, p)
			}
		}
		full, online := w.full, w.online
		var paths []string
		for p := range w.pending {
			paths = append(paths, p)
		}
		if !online || !full && len(paths) == 0 {
			w.mu.Unlock()
			w.settle()
			continue
		}
		w.full, w.pending = false, map[string]bool{}
		w.state, w.message = "syncing", ""
		w.mu.Unlock()

		err := w.pass(full, paths)
		if w.ctx.Err() != nil {
			return
		}
		w.mu.Lock()
		w.passErr = err
		if err != nil {
			w.fails++
			w.due = now.Add(backoff(w.fails - 1))
		} else if full || w.due.IsZero() {
			w.due = now.Add(syncFull)
		}
		w.mu.Unlock()
		if err != nil {
			w.failed(err, false)
		}
		w.settle()
	}
}

// settle shows how the task stands once its downloads are done: synced,
// or why not.
func (w *syncWorker) settle() {
	w.mu.Lock()
	if len(w.queue)+len(w.running) > 0 || w.workers > 0 || w.express {
		w.mu.Unlock()
		return
	}
	w.bytes, w.got = 0, 0
	var err error
	switch {
	case w.space != nil:
		err, w.space = w.space, nil
	case w.failures > 0:
		err = fmt.Errorf("%d 个文件未能下载，稍后重试。%w", w.failures, w.failure)
		w.failures, w.failure = 0, nil
	}
	if err != nil {
		w.fails++
		w.due = time.Now().Add(backoff(w.fails - 1))
		w.mu.Unlock()
		w.failed(err, false)
		return
	}
	done := w.state == "syncing" && w.passErr == nil && w.online
	if done {
		w.fails = 0
		w.state, w.message = "idle", ""
	}
	w.mu.Unlock()
	if done {
		os.Remove(filepath.Join(w.task.Local, partDir)) // if empty
		w.stMu.Lock()
		w.st.Last = time.Now().UnixMilli()
		w.save()
		w.publish()
		w.stMu.Unlock()
	}
}

// snapshot is what the source has in the compared part of the task.
type snapshot struct {
	scopes []string // "" for all of it
	files  map[string]treeEntry
	dirs   map[string]bool
	broken []string // folders the source could not read
}

func (s *snapshot) covers(p string) bool {
	for _, sc := range s.scopes {
		if sc == "" || p == sc || strings.HasPrefix(p, sc+"/") {
			return true
		}
	}
	return false
}

func (s *snapshot) unreadable(p string) bool {
	for _, b := range s.broken {
		if p == b || strings.HasPrefix(p, b+"/") {
			return true
		}
	}
	return false
}

func join(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	}
	return a + "/" + b
}

// pass compares the whole task (full) or the changed paths, and brings
// this folder up to date.
func (w *syncWorker) pass(full bool, paths []string) error {
	if fi, err := os.Stat(w.task.Local); err != nil || !fi.IsDir() {
		return errors.New("本机文件夹不存在，可能是磁盘没有连接：" + w.task.Local)
	}
	if len(paths) > syncPaths {
		full = true
	}
	snap := &snapshot{files: map[string]treeEntry{}, dirs: map[string]bool{}}
	if full {
		snap.scopes = []string{""}
	} else {
		slices.Sort(paths)
		for _, p := range paths {
			if !snap.covers(p) {
				snap.scopes = append(snap.scopes, p)
			}
		}
	}
	for _, sc := range snap.scopes {
		list, err := w.peer.tree(w.ctx, join(w.task.Path, sc))
		if isMissing(err) && sc != "" {
			continue // gone at the source
		}
		if err != nil {
			return err
		}
		if sc != "" && !(len(list) == 1 && list[0].Path == "") {
			snap.dirs[sc] = true
		}
		for _, e := range list {
			p := join(sc, e.Path)
			switch {
			case e.Error:
				snap.broken = append(snap.broken, p)
				snap.dirs[p] = true
			case e.Dir:
				snap.dirs[p] = true
			default:
				snap.files[p] = e
			}
		}
	}
	w.stMu.Lock()
	if full && len(snap.files) == 0 && len(snap.dirs) == 0 && len(w.st.Files) > 0 {
		w.stMu.Unlock()
		return errors.New("对方的文件夹变空了。可能是对方的磁盘没有连接，为防误删，本机文件暂时保持不变")
	}
	jobs := w.compare(snap)
	if full {
		w.cleanParts(jobs)
	}
	w.save()
	w.publish()
	w.stMu.Unlock()
	w.enqueue(jobs)
	return nil
}

func (w *syncWorker) at(rel string) string {
	return filepath.Join(w.task.Local, filepath.FromSlash(rel))
}

func millis(t time.Time) int64 { return t.UnixMilli() }

// changed reports whether the local file differs from right after it was
// written.
func changed(r *syncRec, fi fs.FileInfo) bool {
	return fi.IsDir() || fi.Size() != r.LSize || millis(fi.ModTime()) != r.LMod
}

// localValid reports whether this computer can have a file at p.
func localValid(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." || internal(seg) {
			return false
		}
		if syncOS == "windows" && !validName(seg) {
			return false
		}
	}
	return true
}

func caseless() bool { return syncOS == "windows" || syncOS == "darwin" }

type syncJob struct {
	path string
	size int64
	mod  int64
}

// compare brings the record and this folder in line with snap except for
// downloads, which it returns. The caller holds stMu.
func (w *syncWorker) compare(snap *snapshot) []syncJob {
	st := w.st
	now := time.Now()

	// What this computer cannot have.
	for p := range st.Skipped {
		if snap.covers(p) {
			delete(st.Skipped, p)
		}
	}
	folded := map[string]string{}
	if caseless() {
		for p := range st.Files {
			if !snap.covers(p) {
				folded[strings.ToLower(p)] = p
			}
		}
	}
	names := slices.Sorted(func(yield func(string) bool) {
		for p := range snap.files {
			if !yield(p) {
				return
			}
		}
	})
	for _, p := range names {
		if !localValid(p) {
			st.Skipped[p] = "文件名在本机无效"
			delete(snap.files, p)
			continue
		}
		if caseless() {
			k := strings.ToLower(p)
			if other, ok := folded[k]; ok && other != p {
				st.Skipped[p] = "与「" + other + "」只差大小写，本机无法同时保存"
				delete(snap.files, p)
				continue
			}
			folded[k] = p
		}
	}

	// Gone at the source.
	var gone []string
	for p := range st.Files {
		if snap.covers(p) && !snap.unreadable(p) {
			if _, ok := snap.files[p]; !ok {
				gone = append(gone, p)
			}
		}
	}
	slices.Sort(gone)

	// Renamed or moved: a new path with the size and time of a gone one.
	added := map[[2]int64][]string{}
	for _, p := range names {
		if e, ok := snap.files[p]; ok && st.Files[p] == nil {
			k := [2]int64{e.Size, e.Modified}
			added[k] = append(added[k], p)
		}
	}
	gone = slices.DeleteFunc(gone, func(g string) bool {
		r := st.Files[g]
		k := [2]int64{r.Size, r.Mod}
		if r.Keep || len(added[k]) == 0 {
			return false
		}
		fi, err := os.Lstat(w.at(g))
		if err != nil || changed(r, fi) {
			return false
		}
		for i, to := range added[k] {
			if _, err := os.Lstat(w.at(to)); err == nil {
				continue
			}
			if os.MkdirAll(filepath.Dir(w.at(to)), 0o755) != nil || os.Rename(w.at(g), w.at(to)) != nil {
				return false
			}
			delete(st.Files, g)
			st.Files[to] = r
			delete(st.Conflicts, g)
			added[k] = slices.Delete(added[k], i, i+1)
			return true
		}
		return false
	})

	// Deleted at the source: into the trash unless changed here.
	trash := map[string]bool{}
	for _, g := range gone {
		r := st.Files[g]
		fi, err := os.Lstat(w.at(g))
		switch {
		case err != nil:
			delete(st.Files, g)
			delete(st.Conflicts, g)
		case r.Keep || changed(r, fi):
			st.Conflicts[g] = &SyncConflict{Path: g, Kind: "deleted"}
		default:
			trash[g] = true
		}
	}
	var deadDirs []string
	for d := range st.Dirs {
		if snap.covers(d) && !snap.dirs[d] && !snap.unreadable(d) {
			deadDirs = append(deadDirs, d)
		}
	}
	slices.Sort(deadDirs)
	root, rootErr := os.OpenRoot(w.task.Local)
	if rootErr == nil {
		defer root.Close()
	}
	toTrashHere := func(rel string) bool {
		if rootErr != nil {
			return false
		}
		return toTrash(root, rel, w.task.Device, now) == nil
	}
	for _, d := range deadDirs {
		if !st.Dirs[d] || slices.ContainsFunc(deadDirs, func(o string) bool { return strings.HasPrefix(d, o+"/") }) {
			continue // below another deleted folder
		}
		only, files := w.onlySynced(d, trash)
		if only && files == 0 {
			os.RemoveAll(w.at(d)) // only empty folders
			continue
		}
		if only && toTrashHere(d) {
			for p := range trash {
				if strings.HasPrefix(p, d+"/") {
					delete(trash, p)
					delete(st.Files, p)
				}
			}
		}
	}
	for p := range trash {
		if toTrashHere(p) {
			delete(st.Files, p)
			delete(st.Conflicts, p)
		}
	}
	for i := len(deadDirs) - 1; i >= 0; i-- {
		os.Remove(w.at(deadDirs[i])) // if empty
		delete(st.Dirs, deadDirs[i])
	}

	// Folders.
	dirs := slices.Sorted(func(yield func(string) bool) {
		for d := range snap.dirs {
			if !yield(d) {
				return
			}
		}
	})
	for _, d := range dirs {
		if d == "" || !localValid(d) || snap.unreadable(d) && !st.Dirs[d] {
			continue
		}
		if fi, err := os.Lstat(w.at(d)); err == nil && !fi.IsDir() {
			st.Skipped[d] = "本机已有同名文件"
			continue
		}
		if os.MkdirAll(w.at(d), 0o755) == nil {
			st.Dirs[d] = true
		}
	}

	// Files.
	var jobs []syncJob
	for _, p := range names {
		e, ok := snap.files[p]
		if !ok {
			continue
		}
		r := st.Files[p]
		fi, lerr := os.Lstat(w.at(p))
		if c := st.Conflicts[p]; c != nil {
			if lerr == nil && c.Kind != "deleted" && c.Size == e.Size && c.Mod == e.Modified {
				continue // still waiting for the user
			}
			delete(st.Conflicts, p)
		}
		conflict := func(kind string) {
			st.Conflicts[p] = &SyncConflict{Path: p, Kind: kind, Size: e.Size, Mod: e.Modified}
		}
		switch {
		case lerr == nil && fi.IsDir():
			st.Skipped[p] = "本机已有同名文件夹"
			continue
		case r == nil && lerr == nil:
			if fi.Size() == e.Size && millis(fi.ModTime()) == e.Modified {
				st.Files[p] = &syncRec{Size: e.Size, Mod: e.Modified, LSize: fi.Size(), LMod: millis(fi.ModTime())}
			} else {
				conflict("exists")
			}
			continue
		case r != nil && r.Size == e.Size && r.Mod == e.Modified:
			if lerr == nil {
				continue // the same, or changed only here
			}
		case r != nil && lerr == nil && (r.Keep || changed(r, fi)):
			conflict("modified")
			continue
		}
		if !w.settled(p, e, now) {
			continue
		}
		jobs = append(jobs, syncJob{path: p, size: e.Size, mod: e.Modified})
	}
	return jobs
}

// onlySynced reports whether the local folder d holds nothing but files
// about to go to the trash (and folders), and how many.
func (w *syncWorker) onlySynced(d string, trash map[string]bool) (ok bool, files int) {
	ok = true
	filepath.WalkDir(w.at(d), func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			ok = false
			return fs.SkipAll
		}
		if e.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(w.task.Local, p)
		if !trash[filepath.ToSlash(rel)] {
			ok = false
			return fs.SkipAll
		}
		files++
		return nil
	})
	return ok, files
}

// settled reports whether a file at the source is done being written: not
// changed in the last moments, or the same as when it was last seen that
// long ago. Otherwise it is looked at again later.
func (w *syncWorker) settled(p string, e treeEntry, now time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	age := now.Sub(time.UnixMilli(e.Modified))
	s, seen := w.seen[p]
	if age < 0 || age >= syncStable || seen && s[0] == e.Size && s[1] == e.Modified && now.Sub(time.UnixMilli(s[2])) >= syncStable {
		delete(w.seen, p)
		return true
	}
	if !seen || s[0] != e.Size || s[1] != e.Modified {
		w.seen[p] = [3]int64{e.Size, e.Modified, now.UnixMilli()}
	}
	w.later[p] = now.Add(syncStable)
	return false
}

func partFile(j syncJob) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%s\x00%d\x00%d", j.path, j.size, j.mod))
	return hex.EncodeToString(sum[:12]) + ".part"
}

// cleanParts removes unfinished downloads no longer wanted.
func (w *syncWorker) cleanParts(jobs []syncJob) {
	dir := filepath.Join(w.task.Local, partDir)
	want := map[string]bool{}
	w.mu.Lock()
	for _, j := range append(slices.Clone(w.queue), jobs...) {
		want[partFile(j)] = true
	}
	for _, r := range w.running {
		want[partFile(r.job)] = true
	}
	busy := len(w.queue)+len(w.running) > 0
	w.mu.Unlock()
	old, _ := os.ReadDir(dir)
	for _, e := range old {
		if !want[e.Name()] {
			os.Remove(filepath.Join(dir, e.Name()))
		}
	}
	if len(jobs) == 0 && !busy {
		os.Remove(dir)
	}
}

type spaceError struct{ need int64 }

var errSpace = errors.New("本机磁盘空间不足")

func (e *spaceError) Error() string {
	return fmt.Sprintf("本机磁盘空间不足，还需要 %s，腾出空间后会继续", sizeText(e.need))
}
func (e *spaceError) Is(target error) bool { return target == errSpace }

func sizeText(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%d KB", (n+1023)/1024)
}

const expressSize = 16 << 20 // files the extra worker takes

// enqueue adds downloads. A newer version of a file replaces the one
// waiting or running.
func (w *syncWorker) enqueue(jobs []syncJob) {
	if len(jobs) == 0 {
		return
	}
	os.MkdirAll(filepath.Join(w.task.Local, partDir), 0o700)
	w.mu.Lock()
	defer w.mu.Unlock()
	w.space = nil
	for _, j := range jobs {
		if r := w.running[j.path]; r != nil {
			if r.job == j {
				continue
			}
			r.cancel()
		}
		if i := slices.IndexFunc(w.queue, func(q syncJob) bool { return q.path == j.path }); i >= 0 {
			w.bytes -= w.queue[i].size
			w.queue[i] = j
		} else {
			w.queue = append(w.queue, j)
		}
		w.bytes += j.size
	}
	slices.SortStableFunc(w.queue, func(a, b syncJob) int { return cmp.Compare(a.size, b.size) })
	for w.workers < min(syncParallel, len(w.running)+len(w.queue)) {
		w.workers++
		go w.work(false)
	}
	// All busy: one more for small files, so a small change is not stuck
	// behind large ones.
	if w.workers == syncParallel && !w.express && len(w.queue) > 0 && w.queue[0].size <= expressSize {
		w.express = true
		go w.work(true)
	}
}

// work downloads from the queue until it is empty (express: until no small
// file waits).
func (w *syncWorker) work(express bool) {
	parts := filepath.Join(w.task.Local, partDir)
	for {
		w.mu.Lock()
		if w.ctx.Err() != nil || w.space != nil || len(w.queue) == 0 || express && w.queue[0].size > expressSize {
			if express {
				w.express = false
			} else {
				w.workers--
			}
			w.mu.Unlock()
			w.kick()
			return
		}
		j := w.queue[0]
		w.queue = w.queue[1:]
		ctx, cancel := context.WithCancel(w.ctx)
		r := &runningJob{job: j, cancel: cancel}
		w.running[j.path] = r
		w.mu.Unlock()
		err := w.one(ctx, j, parts)
		cancel()
		w.mu.Lock()
		if w.running[j.path] == r {
			delete(w.running, j.path)
		}
		switch {
		case err == nil, errors.Is(err, context.Canceled):
			// Done, replaced by a newer version, or the task ended.
		case errors.Is(err, errSpace):
			// The others will not fit either; the next comparison retries.
			w.space = err
			w.queue = nil
		default:
			w.failures++
			if w.failure == nil {
				w.failure = fmt.Errorf("%s：%w", j.path, err)
			}
		}
		w.mu.Unlock()
		w.kick()
	}
}

func (w *syncWorker) one(ctx context.Context, j syncJob, parts string) error {
	part := filepath.Join(parts, partFile(j))
	have := int64(0)
	if fi, err := os.Stat(part); err == nil {
		have = fi.Size()
	}
	if free, err := available(parts); err == nil && free < j.size-have+keepFree {
		return &spaceError{need: j.size - have + keepFree - free}
	}
	counted := int64(0)
	err := w.peer.fetch(ctx, join(w.task.Path, j.path), part, j.size, j.mod, func(n int64) {
		w.mu.Lock()
		w.got += n - counted
		counted = n
		w.mu.Unlock()
	})
	if err != nil {
		return err
	}
	return w.place(ctx, j, part)
}

// place moves a finished download to its path, unless the local file
// changed meanwhile, which makes it a conflict.
func (w *syncWorker) place(ctx context.Context, j syncJob, part string) error {
	w.stMu.Lock()
	defer w.stMu.Unlock()
	if ctx.Err() != nil {
		os.Remove(part) // a newer version replaced it
		return ctx.Err()
	}
	st := w.st
	target := w.at(j.path)
	r := st.Files[j.path]
	fi, err := os.Lstat(target)
	if err == nil && (r == nil || r.Keep || changed(r, fi)) {
		os.Remove(part)
		kind := "exists"
		if r != nil {
			kind = "modified"
		}
		st.Conflicts[j.path] = &SyncConflict{Path: j.path, Kind: kind, Size: j.size, Mod: j.mod}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return &localError{err}
	}
	when := time.UnixMilli(j.mod)
	os.Chtimes(part, when, when)
	if err := os.Rename(part, target); err != nil {
		return &localError{err}
	}
	fi, err = os.Lstat(target)
	if err != nil {
		return &localError{err}
	}
	st.Files[j.path] = &syncRec{Size: j.size, Mod: j.mod, LSize: fi.Size(), LMod: millis(fi.ModTime())}
	delete(st.Conflicts, j.path)
	delete(st.Skipped, j.path)
	for d := path.Dir(j.path); d != "."; d = path.Dir(d) {
		st.Dirs[d] = true
	}
	return nil
}

// resolve settles a conflict.
func (w *syncWorker) resolve(p, use string) error {
	w.stMu.Lock()
	defer w.stMu.Unlock()
	st := w.st
	c := st.Conflicts[p]
	if c == nil || use != "remote" && use != "local" {
		return errNoConflict
	}
	fi, lerr := os.Lstat(w.at(p))
	if use == "remote" {
		if lerr == nil {
			root, err := os.OpenRoot(w.task.Local)
			if err != nil {
				return &localError{err}
			}
			err = toTrash(root, p, "", time.Now())
			root.Close()
			if err != nil {
				return &localError{err}
			}
		}
		delete(st.Files, p)
	} else {
		if c.Kind == "deleted" || lerr != nil {
			delete(st.Files, p)
		} else {
			st.Files[p] = &syncRec{Size: c.Size, Mod: c.Mod, LSize: fi.Size(), LMod: millis(fi.ModTime()), Keep: true}
		}
	}
	delete(st.Conflicts, p)
	w.save()
	w.publish()
	if use == "remote" && c.Kind != "deleted" {
		w.mu.Lock()
		w.pending[p] = true
		w.mu.Unlock()
		w.kick()
	}
	return nil
}
