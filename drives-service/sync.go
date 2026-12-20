package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/rclone/rclone/fs"
	"github.com/rclone/rclone/fs/walk"
	"github.com/rclone/rclone/lib/diskusage"
	"github.com/rclone/rclone/lib/encoder"
)

const (
	partDir   = ".anypath-download" // unfinished files, in the local folder
	parallel  = 3
	keepFree  = 256 << 20
	failShown = 20
)

// record is what a task knows about one file of the drive.
type record struct {
	Size int64  `json:"size"`
	Mod  int64  `json:"mod"` // unix milliseconds
	ID   string `json:"id,omitempty"`
	MD5  string `json:"md5,omitempty"`
	// Local is where it was saved, a slash path; "" if it was only seen.
	Local string `json:"local,omitempty"`
	// Fresh: not yet seen again since the download. If it is different then,
	// it was still being uploaded.
	Fresh bool `json:"fresh,omitempty"`
	// Gone: no longer on the drive. Kept to know it if it comes back.
	Gone bool `json:"gone,omitempty"`
}

type failure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

// result is the outcome of the last check.
type result struct {
	Checked int64     `json:"checked,omitempty"` // unix milliseconds
	Got     int       `json:"got"`
	Removed int       `json:"removed"` // local files deleted, gone on the drive
	Error   string    `json:"error,omitempty"`
	Failed  []failure `json:"failed,omitempty"`
	Fails   int       `json:"fails,omitempty"` // len(Failed) before shortening
}

// state is the record of a task, <data>/downloads/<task>.json.
type state struct {
	file string

	mu      sync.Mutex
	saved   time.Time
	Files   map[string]*record `json:"files"` // by path below Task.Dir
	Started bool               `json:"started"`
	Last    result             `json:"last"`
}

func stateFile(data, id string) string { return filepath.Join(data, "downloads", id+".json") }

// loadState starts afresh without a readable file: files that are already
// there are recognised, and nothing is taken away that is not in the record.
func loadState(file string) *state {
	st := &state{file: file}
	if b, err := os.ReadFile(file); err == nil && json.Unmarshal(b, st) != nil {
		*st = state{file: file}
	}
	if st.Files == nil {
		st.Files = map[string]*record{}
	}
	return st
}

// save writes the record. The caller holds mu.
func (st *state) save() error {
	b, _ := json.Marshal(st)
	st.saved = time.Now()
	return writeFile(st.file, b)
}

// progress is what a running check is doing.
type progress struct {
	Phase   string   `json:"phase"` // "scan" or "download"
	Files   int      `json:"files"`
	Done    int      `json:"done"`
	Bytes   int64    `json:"bytes"`
	Got     int64    `json:"got"`
	Current []string `json:"current"`
}

// item is one file on the drive.
type item struct {
	path string
	size int64
	mod  int64
	id   string
	obj  fs.Object
}

// job is a file to download.
type job struct {
	item
	local   string
	replace bool // local is the previous version this task downloaded
}

// check is one run of a task.
type check struct {
	task Task
	st   *state

	mu      sync.Mutex
	now     progress
	failed  []failure
	got     int
	removed int
	taken   map[string]bool // local names spoken for, folded

	looked sync.Once
	absent error // the local folder cannot be used
}

// ready reports whether the local folder can be used. It is looked at only
// when a file there has to be read, written or moved, so a check that finds
// nothing new on the drive leaves a sleeping or unplugged disk alone.
func (c *check) ready() error {
	c.looked.Do(func() {
		if fi, err := os.Stat(c.task.Local); err != nil || !fi.IsDir() {
			c.absent = plain("本地文件夹不存在，可能是磁盘没有连接：" + c.task.Local)
		}
	})
	return c.absent
}

func (c *check) fail(p string, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.failed = append(c.failed, failure{p, reason(err)})
}

func (c *check) progress() *progress {
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.now
	p.Current = slices.Clone(p.Current)
	return &p
}

// run checks the folder once. It reports whether everything went well.
func (c *check) run(ctx context.Context, drives *Drives) bool {
	err := c.all(ctx, drives)
	c.st.mu.Lock()
	defer c.st.mu.Unlock()
	if ctx.Err() != nil {
		c.st.save()
		return false
	}
	last := result{Checked: time.Now().UnixMilli(), Got: c.got, Removed: c.removed, Fails: len(c.failed)}
	if err != nil {
		last.Error = reason(err)
	}
	last.Failed = c.failed[:min(len(c.failed), failShown)]
	c.st.Last = last
	if e := c.st.save(); e != nil && err == nil {
		err = e
		c.st.Last.Error = "无法保存下载记录：" + e.Error()
	}
	return err == nil && len(c.failed) == 0
}

func (c *check) all(ctx context.Context, drives *Drives) error {
	f, err := drives.Fs(ctx, c.task.Drive)
	if err != nil {
		return err
	}
	items, whole, err := c.scan(ctx, f)
	if errors.Is(err, fs.ErrorDirNotFound) {
		return plain("网盘中找不到这个目录，可能已移动、改名或删除")
	}
	if err != nil {
		return err
	}
	// Without the local folder the record stays as it was.
	c.st.mu.Lock()
	before := make(map[string]*record, len(c.st.Files))
	for p, r := range c.st.Files {
		cp := *r
		before[p] = &cp
	}
	c.st.mu.Unlock()
	err = c.apply(ctx, items, whole)
	if c.absent != nil {
		c.st.mu.Lock()
		c.st.Files = before
		c.st.mu.Unlock()
		return c.absent
	}
	return err
}

// scan lists the files below the folder of the task. whole is false if a
// folder could not be read.
func (c *check) scan(ctx context.Context, f fs.Fs) (items []item, whole bool, err error) {
	c.mu.Lock()
	c.now = progress{Phase: "scan"}
	c.mu.Unlock()
	whole = true
	err = walk.Walk(ctx, f, c.task.Dir, true, -1, func(dir string, entries fs.DirEntries, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			if dir == c.task.Dir {
				return err
			}
			whole = false
			c.fail(c.below(dir)+"/", err)
			return nil
		}
		entries.ForObject(func(o fs.Object) {
			it := item{path: c.below(o.Remote()), size: o.Size(), mod: o.ModTime(ctx).UnixMilli(), obj: o}
			if own, ok := o.(fs.IDer); ok {
				it.id = own.ID()
			}
			items = append(items, it)
		})
		c.mu.Lock()
		c.now.Files = len(items)
		c.mu.Unlock()
		return nil
	})
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	return items, whole, err
}

func (c *check) below(p string) string {
	return strings.TrimPrefix(strings.TrimPrefix(p, c.task.Dir), "/")
}

// localName is the path of a file on this computer, "" if it cannot have one.
func localName(p string) string {
	segs := strings.Split(p, "/")
	for i, s := range segs {
		s = encoder.OS.FromStandardName(s)
		if s == "" || s == "." || s == ".." || strings.ContainsAny(s, "/\x00") || runtime.GOOS == "windows" && device(s) {
			return ""
		}
		segs[i] = s
	}
	if segs[0] == legacyTrash || segs[0] == partDir {
		return ""
	}
	return strings.Join(segs, "/")
}

// apply brings the local folder up to date with items.
func (c *check) apply(ctx context.Context, items []item, whole bool) error {
	t, st := c.task, c.st
	if t.Mirror && whole && len(items) == 0 {
		st.mu.Lock()
		had := len(st.Files) > 0
		st.mu.Unlock()
		if had {
			return plain("网盘目录变空了。可能是网盘那边的磁盘没有挂载，为防误删，本地文件暂时保持不变")
		}
	}
	slices.SortFunc(items, func(a, b item) int { return strings.Compare(a.path, b.path) })
	there := map[string]bool{}
	for _, it := range items {
		there[it.path] = true
	}
	c.renamed(items, there)
	if c.absent != nil {
		return c.absent
	}

	c.taken = map[string]bool{}
	var list []item
	locals := map[string]string{}
	for i, it := range items {
		local := localName(it.path)
		// Files this task leaves alone are no failures.
		known := st.Files[it.path]
		if !t.Mirror && (known != nil && !known.Gone || t.Later && !st.Started) &&
			(local == "" || c.taken[fold(local)]) {
			if known == nil {
				c.keep(it, "", "", false)
			}
			continue
		}
		switch {
		case i > 0 && items[i-1].path == it.path:
			c.fail(it.path, plain("网盘的同一文件夹里有同名文件，只下载第一个"))
			continue
		case local == "":
			if t.wants(it.path, it.size) {
				c.fail(it.path, plain("这台电脑不支持这个文件名，请在网盘中改名"))
			}
			continue
		case c.taken[fold(local)]:
			c.fail(it.path, plain("与另一个文件只差大小写，这台电脑无法同时保存"))
			continue
		}
		c.taken[fold(local)] = true
		locals[it.path] = local
		list = append(list, it)
	}
	var jobs []job
	for _, it := range list {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if j := c.decide(ctx, it, locals[it.path]); j != nil {
			jobs = append(jobs, *j)
		}
		if c.absent != nil {
			return c.absent
		}
	}
	if whole {
		c.missing(there)
		if c.absent != nil {
			return c.absent
		}
	}
	err := c.download(ctx, jobs)
	st.mu.Lock()
	defer st.mu.Unlock()
	if whole && err == nil {
		st.Started = true
	}
	return err
}

// renamed follows files that the drive knows by an ID to their new path.
func (c *check) renamed(items []item, there map[string]bool) {
	st := c.st
	st.mu.Lock()
	defer st.mu.Unlock()
	was := map[string]string{}
	for p, r := range st.Files {
		if r.ID != "" && !there[p] {
			was[r.ID] = p
		}
	}
	for _, it := range items {
		old, ok := was[it.id]
		if it.id == "" || !ok || st.Files[it.path] != nil {
			continue
		}
		r := st.Files[old]
		if to := localName(it.path); c.task.Mirror && r.Local != "" && r.Local != to && to != "" {
			if c.ready() != nil {
				return
			}
			if _, err := os.Lstat(at(c.task.Local, to)); err == nil {
				continue
			}
			if _, err := os.Lstat(at(c.task.Local, r.Local)); err != nil {
				continue
			}
			if os.MkdirAll(at(c.task.Local, path.Dir(to)), 0755) != nil ||
				os.Rename(at(c.task.Local, r.Local), at(c.task.Local, to)) != nil {
				continue
			}
			prune(c.task.Local, r.Local)
			r.Local = to
		}
		delete(st.Files, old)
		delete(was, it.id)
		st.Files[it.path] = r
	}
}

// decide updates the record of a file and returns a job if it has to be
// downloaded.
func (c *check) decide(ctx context.Context, it item, local string) *job {
	t, st := c.task, c.st
	st.mu.Lock()
	r := st.Files[it.path]
	st.mu.Unlock()
	same := false
	if r != nil {
		same = r.Size == it.size && (r.Mod == it.mod || r.MD5 != "" && r.MD5 == md5Of(ctx, it.obj))
		st.mu.Lock()
		switch {
		case r.Gone && !same && !t.Mirror:
			// Another file with the name of an earlier one.
			delete(st.Files, it.path)
			r = nil
		case !t.Mirror && (same || !r.Fresh || r.Local == ""):
			r.Size, r.Mod, r.Gone, r.Fresh = it.size, it.mod, false, false
			st.mu.Unlock()
			return nil
		case same:
			r.Mod, r.Gone, r.Fresh = it.mod, false, false
			if r.Local != "" {
				// Only changes on the drive are followed; what was deleted
				// or changed here stays so.
				st.mu.Unlock()
				return nil
			}
		}
		st.mu.Unlock()
	}
	if r == nil && t.Later && !t.Mirror && !st.Started {
		c.keep(it, "", "", false)
		return nil
	}
	if !t.wants(it.path, it.size) {
		return nil
	}
	if it.size < 0 {
		c.fail(it.path, plain("网盘没有给出文件大小，无法下载"))
		return nil
	}
	if c.ready() != nil {
		return nil
	}
	if r != nil && r.Local != "" {
		fi, err := os.Lstat(at(t.Local, r.Local))
		switch {
		case err != nil:
			// Only a mirroring task brings back what was deleted here; a
			// half-uploaded file that was deleted is complete now.
			return &job{item: it, local: r.Local}
		case same:
			return nil
		case fi.IsDir():
			c.fail(it.path, plain("本地已有同名文件夹"))
			return nil
		case t.Mirror || fi.Size() == r.Size:
			return &job{item: it, local: r.Local, replace: true}
		}
	}
	// Not downloaded by this task yet.
	fi, err := os.Lstat(at(t.Local, local))
	if err != nil {
		return &job{item: it, local: local}
	}
	if fi.IsDir() {
		c.fail(it.path, plain("本地已有同名文件夹"))
		return nil
	}
	if fi.Size() == it.size {
		want := md5Of(ctx, it.obj)
		if want != "" {
			if got, err := md5File(at(t.Local, local)); err != nil || got != want {
				return &job{item: it, local: local}
			}
		}
		c.keep(it, local, want, false)
		return nil
	}
	return &job{item: it, local: local}
}

// keep records a file.
func (c *check) keep(it item, local, sum string, fresh bool) {
	st := c.st
	st.mu.Lock()
	defer st.mu.Unlock()
	st.Files[it.path] = &record{Size: it.size, Mod: it.mod, ID: it.id, MD5: sum, Local: local, Fresh: fresh}
	if time.Since(st.saved) > 5*time.Second {
		st.save()
	}
}

// missing deals with recorded files that are no longer on the drive.
func (c *check) missing(there map[string]bool) {
	st := c.st
	st.mu.Lock()
	defer st.mu.Unlock()
	for p, r := range st.Files {
		if there[p] {
			continue
		}
		if !c.task.Mirror {
			r.Gone = true
			continue
		}
		// What was gone before the task became a mirror stays.
		if r.Local != "" && !r.Gone {
			if c.ready() != nil {
				return
			}
			if fi, err := os.Lstat(at(c.task.Local, r.Local)); err == nil && !fi.IsDir() {
				if err := os.Remove(at(c.task.Local, r.Local)); err != nil {
					c.fail(p, &localError{err})
					continue
				}
				c.removed++
				prune(c.task.Local, r.Local)
			}
		}
		delete(st.Files, p)
	}
}

// prune removes the folders that became empty when rel went away.
func prune(root, rel string) {
	for dir := path.Dir(rel); dir != "."; dir = path.Dir(dir) {
		if os.Remove(at(root, dir)) != nil {
			return
		}
	}
}

// partName changes with the file, so that no download goes on with an old
// version.
func partName(it item) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%s\x00%d\x00%d\x00%s", it.path, it.size, it.mod, it.id))
	return hex.EncodeToString(sum[:12]) + ".part"
}

func (c *check) download(ctx context.Context, jobs []job) error {
	if len(jobs) == 0 {
		// Leftover parts go with the next download; the folder is not
		// touched when nothing changed.
		return nil
	}
	parts := filepath.Join(c.task.Local, partDir)
	wanted := map[string]bool{}
	c.mu.Lock()
	c.now = progress{Phase: "download", Files: len(jobs)}
	for _, j := range jobs {
		wanted[partName(j.item)] = true
		c.now.Bytes += j.size
	}
	c.mu.Unlock()
	old, _ := os.ReadDir(parts)
	for _, e := range old {
		if strings.HasSuffix(e.Name(), ".part") && !wanted[e.Name()] {
			os.Remove(filepath.Join(parts, e.Name()))
		}
	}
	defer os.Remove(parts) // if empty
	if err := os.MkdirAll(parts, 0700); err != nil {
		return &localError{err}
	}
	// A full disk ends the check: the other files will not fit either.
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	queue := make(chan job)
	var wg sync.WaitGroup
	for range parallel {
		wg.Go(func() {
			for j := range queue {
				err := c.one(ctx, j, parts)
				if err == nil || ctx.Err() != nil {
					continue
				}
				if errors.Is(err, errSpace) {
					stop(err)
					continue
				}
				c.fail(j.path, err)
			}
		})
	}
feed:
	for _, j := range jobs {
		select {
		case queue <- j:
		case <-ctx.Done():
			break feed
		}
	}
	close(queue)
	wg.Wait()
	return context.Cause(ctx)
}

var available = func(dir string) (int64, error) {
	disk, err := diskusage.New(dir)
	return int64(min(disk.Available, 1<<62)), err
}

var errSpace = plain("电脑磁盘空间不足，腾出空间后会继续下载")

func (c *check) one(ctx context.Context, j job, parts string) error {
	part := filepath.Join(parts, partName(j.item))
	have := int64(0)
	if fi, err := os.Stat(part); err == nil {
		have = fi.Size()
	}
	if free, err := available(parts); err == nil && free < j.size-have+keepFree {
		return errSpace
	}
	c.mu.Lock()
	c.now.Current = append(c.now.Current, j.path)
	c.mu.Unlock()
	counted := int64(0)
	defer func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if i := slices.Index(c.now.Current, j.path); i >= 0 {
			c.now.Current = slices.Delete(c.now.Current, i, i+1)
		}
		c.now.Done++
		c.now.Got += j.size - counted
	}()
	sum, err := fetch(ctx, j.obj, part, func(have int64) {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.now.Got += have - counted
		counted = have
	})
	if err != nil {
		return err
	}
	local, err := c.place(j, part)
	if err != nil {
		return &localError{err}
	}
	c.keep(j.item, local, sum, true)
	c.mu.Lock()
	c.got++
	c.mu.Unlock()
	return nil
}

// place moves a complete file to its name and returns that name.
func (c *check) place(j job, part string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	root, local := c.task.Local, j.local
	if err := os.MkdirAll(at(root, path.Dir(local)), 0755); err != nil {
		return "", err
	}
	if fi, err := os.Lstat(at(root, local)); err == nil {
		switch {
		case c.task.Mirror:
			// Replaced by the rename below, for good.
			if fi.IsDir() {
				return "", errors.New("本地已有同名文件夹")
			}
		case !j.replace:
			local = c.free(local)
		}
	}
	if j.mod > 0 {
		when := time.UnixMilli(j.mod)
		os.Chtimes(part, when, when)
	}
	return local, os.Rename(part, at(root, local))
}

// free finds an unused name for a file next to one the user has there. The
// caller holds mu.
func (c *check) free(local string) string {
	ext := path.Ext(local)
	base := strings.TrimSuffix(local, ext)
	if base == "" || strings.HasSuffix(base, "/") {
		base, ext = local, ""
	}
	for i := 2; ; i++ {
		name := fmt.Sprintf("%s (%d)%s", base, i, ext)
		if _, err := os.Lstat(at(c.task.Local, name)); err != nil && !c.taken[fold(name)] {
			c.taken[fold(name)] = true
			return name
		}
	}
}
