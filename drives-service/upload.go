package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/rclone/rclone/fs"
	"github.com/rclone/rclone/fs/accounting"
	"github.com/rclone/rclone/fs/operations"
)

// stagingKeep is how long an unfinished upload without new data is kept.
const stagingKeep = 24 * time.Hour

// uploads collects parts in <data>/staging and sends complete files to the
// drive. PikPak needs a checksum of the whole file before the first byte.
type uploads struct {
	dir string
	mu  sync.Mutex
	all map[string]*upload
}

type upload struct {
	file string
	mu   sync.Mutex // held while a part is written

	// Set once all parts are there.
	state sync.Mutex
	group string
	done  chan struct{}
	err   error
}

func newUploads(data string) *uploads {
	return &uploads{dir: filepath.Join(data, "staging"), all: map[string]*upload{}}
}

func (u *uploads) get(t target) *upload {
	sum := sha256.Sum256([]byte(t.drive.ID + "\x00" + t.rel))
	key := hex.EncodeToString(sum[:16])
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.all[key] == nil {
		u.all[key] = &upload{file: filepath.Join(u.dir, key)}
	}
	return u.all[key]
}

func (p *upload) received() int64 {
	if fi, err := os.Stat(p.file); err == nil {
		return fi.Size()
	}
	return 0
}

// sending returns the transfer to the drive in progress or just finished.
func (p *upload) sending() (done chan struct{}, group string) {
	p.state.Lock()
	defer p.state.Unlock()
	return p.done, p.group
}

// Clean removes unfinished uploads nobody continued.
func (u *uploads) Clean(now time.Time) {
	u.mu.Lock()
	defer u.mu.Unlock()
	for key, p := range u.all {
		if !p.mu.TryLock() {
			continue
		}
		if done, _ := p.sending(); done == nil || closed(done) {
			delete(u.all, key)
		}
		p.mu.Unlock()
	}
	list, _ := os.ReadDir(u.dir)
	for _, e := range list {
		if fi, err := e.Info(); err == nil && u.all[e.Name()] == nil && now.Sub(fi.ModTime()) >= stagingKeep {
			os.Remove(filepath.Join(u.dir, e.Name()))
		}
	}
}

func closed(c chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

// answer reports a transfer to the drive: finished, failed or pending with
// the bytes written so far.
func (s *Service) answer(w http.ResponseWriter, t target, p *upload, done chan struct{}, group string) {
	size := p.received()
	if !closed(done) {
		writeJSON(w, 202, map[string]any{"offset": size, "done": false, "pending": true,
			"written": min(size, accounting.StatsGroup(context.Background(), group).GetBytes())})
		return
	}
	p.state.Lock()
	err := p.err
	p.state.Unlock()
	switch {
	case err == nil:
		writeJSON(w, 201, map[string]any{"done": true})
	case errors.Is(err, errExists):
		fail(w, 412, "目标已存在")
	case errors.Is(err, errFolder):
		fail(w, 409, "同名文件夹已存在")
	default:
		// The parts are kept: sending offset=size again retries.
		writeJSON(w, http.StatusFailedDependency, map[string]any{"offset": size, "error": explain(err)})
	}
}

// uploaded reports how much of a file has arrived, or how far it has got on
// its way to the drive.
func (s *Service) uploaded(w http.ResponseWriter, t target) {
	p := s.uploads.get(t)
	if done, group := p.sending(); done != nil {
		s.answer(w, t, p, done, group)
		return
	}
	writeJSON(w, 200, map[string]int64{"offset": p.received()})
}

func number(v string) (int64, bool) {
	n, err := strconv.ParseInt(v, 10, 64)
	return n, err == nil && n >= 0 && n <= 1<<42
}

var (
	errExists = errors.New("exists")
	errFolder = errors.New("folder")
)

// free fails if the target may not be written.
func free(ctx context.Context, f fs.Fs, rel string, keep bool) (fs.Object, error) {
	o, dir, err := stat(ctx, f, rel)
	switch {
	case err != nil:
		return nil, err
	case dir:
		return nil, errFolder
	case o != nil && keep:
		return nil, errExists
	}
	return o, nil
}

// upload takes one part at ?offset=N of a file of ?size=M. The last part
// starts the transfer to the drive; an existing file is replaced unless the
// request says If-None-Match: *.
func (s *Service) upload(w http.ResponseWriter, r *http.Request, t target) {
	q := r.URL.Query()
	offset, ok1 := number(q.Get("offset"))
	size, ok2 := number(q.Get("size"))
	if !ok1 || !ok2 || offset > size {
		fail(w, 400, "参数无效")
		return
	}
	if !validName(t.name()) {
		fail(w, 400, "文件名无效")
		return
	}
	keep := r.Header.Get("If-None-Match") == "*"
	p := s.uploads.get(t)
	if !p.mu.TryLock() {
		fail(w, http.StatusTooManyRequests, "此文件正在由另一台设备上传")
		return
	}
	defer p.mu.Unlock()
	if done, group := p.sending(); done != nil {
		if !closed(done) {
			s.answer(w, t, p, done, group)
			return
		}
		p.state.Lock()
		p.done = nil
		p.state.Unlock()
	}
	ctx, cancel := context.WithTimeout(r.Context(), readLimit)
	defer cancel()
	var f fs.Fs
	if offset == 0 || size == offset {
		// Refuse before the data is sent, not after.
		var err error
		if f, err = s.drives.Fs(ctx, t.drive.ID); err == nil {
			_, err = free(ctx, f, t.rel, keep)
		}
		switch {
		case errors.Is(err, errExists):
			fail(w, 412, "目标已存在")
			return
		case errors.Is(err, errFolder):
			fail(w, 409, "同名文件夹已存在")
			return
		case err != nil:
			s.driveFailed(w, t.drive.ID, err)
			return
		}
	}
	cur := p.received()
	flag := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if offset == 0 {
		flag |= os.O_TRUNC
		cur = 0
	} else if offset != cur {
		writeJSON(w, 409, map[string]int64{"offset": cur})
		return
	}
	if err := os.MkdirAll(s.uploads.dir, 0700); err != nil {
		fail(w, 507, "电脑上无法暂存文件")
		return
	}
	out, err := os.OpenFile(p.file, flag, 0600)
	if err != nil {
		fail(w, 507, "电脑上无法暂存文件")
		return
	}
	n, err := io.Copy(out, io.LimitReader(r.Body, size-offset+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	end := offset + n
	switch {
	case end > size:
		os.Remove(p.file)
		fail(w, 400, "内容超过声明的大小")
		return
	case err != nil:
		writeJSON(w, 500, map[string]any{"offset": end, "error": "写入中断，请检查电脑的磁盘空间"})
		return
	case end < size:
		writeJSON(w, 200, map[string]any{"offset": end, "done": false})
		return
	}
	done, group := s.send(t, p, size, keep)
	select {
	case <-done:
	case <-time.After(slowLimit):
	}
	s.answer(w, t, p, done, group)
}

// send copies the complete staged file to the drive in the background.
func (s *Service) send(t target, p *upload, size int64, keep bool) (chan struct{}, string) {
	done, group := make(chan struct{}), "upload-"+newID()
	p.state.Lock()
	p.done, p.group, p.err = done, group, nil
	p.state.Unlock()
	go func() {
		err := s.copy(accounting.WithStatsGroup(context.Background(), group), t, p, keep)
		if err == nil || errors.Is(err, errExists) || errors.Is(err, errFolder) {
			os.Remove(p.file)
			s.note(t.drive.ID, nil)
		} else {
			s.note(t.drive.ID, err)
		}
		p.state.Lock()
		p.err = err
		p.state.Unlock()
		close(done)
	}()
	return done, group
}

func (s *Service) copy(ctx context.Context, t target, p *upload, keep bool) error {
	f, err := s.drives.Fs(ctx, t.drive.ID)
	if err != nil {
		return err
	}
	old, err := free(ctx, f, t.rel, keep)
	if err != nil {
		return err
	}
	staging, err := fs.NewFs(ctx, s.uploads.dir)
	if err != nil {
		return err
	}
	src, err := staging.NewObject(ctx, filepath.Base(p.file))
	if err != nil {
		return err
	}
	_, err = operations.Copy(ctx, f, old, t.rel, src)
	return err
}
