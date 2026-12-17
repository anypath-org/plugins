package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rclone/rclone/fs"
	"github.com/rclone/rclone/fs/operations"
)

// The host gives up on a request that has no answer after 30 seconds.
var (
	readLimit = 25 * time.Second
	slowLimit = 15 * time.Second
)

// Service answers the device program: /local/... from the view on this
// machine and /svc/drives/v1/<key>/..., in the form of the service of 文件.
// The account's other devices could ask for the latter too, but only the
// local channel tells the key: drives are for the computer they were added
// on. The device program adds the token; nothing else reaches the program.
type Service struct {
	key     string
	drives  *Drives
	uploads *uploads
	runner  *Runner
	token   string

	mu     sync.Mutex
	failed map[string]string // drive ID → last error, shown on this machine only
}

func NewService(drives *Drives, token string) (*Service, error) {
	data := drives.store.data
	file := filepath.Join(data, "view.key")
	key, err := os.ReadFile(file)
	if err != nil || len(key) != 32 {
		key = []byte(newID() + newID())[:32]
		if err := writeFile(file, key); err != nil {
			return nil, err
		}
	}
	return &Service{key: string(key), drives: drives, uploads: newUploads(data), runner: NewRunner(drives), token: token, failed: map[string]string{}}, nil
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// note remembers whether a drive works, for the list on this machine.
func (s *Service) note(id string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil || errors.Is(err, fs.ErrorObjectNotFound) || errors.Is(err, fs.ErrorDirNotFound) || errors.Is(err, context.Canceled) {
		delete(s.failed, id)
	} else {
		s.failed[id] = (&driveError{err}).Error()
	}
}

func (s *Service) driveFailed(w http.ResponseWriter, id string, err error) {
	s.note(id, err)
	text := explain(err)
	if text == unexplained {
		text = reason(err)
	}
	fail(w, status(err), text)
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		fail(w, 403, "forbidden")
		return
	}
	if rest, ok := strings.CutPrefix(r.URL.Path, "/local/"); ok {
		s.local(w, r, rest)
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/svc/drives/v1/")
	key, rest, _ := strings.Cut(rest, "/")
	switch {
	case !ok || subtle.ConstantTimeCompare([]byte(key), []byte(s.key)) != 1:
		fail(w, 404, "not found")
	case rest == "":
		s.list(w, r)
	default:
		s.files(w, r, rest)
	}
}

func (s *Service) list(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		fail(w, 405, "method not allowed")
		return
	}
	list, err := s.drives.store.List()
	if err != nil {
		fail(w, 500, "网盘列表无法读取")
		return
	}
	out := []map[string]string{}
	for _, d := range list {
		out = append(out, map[string]string{"name": d.Name, "mode": d.Mode, "type": d.Type})
	}
	writeJSON(w, 200, out)
}

type entry struct {
	Name     string `json:"name"`
	Dir      bool   `json:"dir,omitempty"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"` // unix milliseconds, 0 if unknown
}

// target is a request path resolved to a drive and a path inside it.
type target struct {
	drive Drive
	rel   string // "" for the top of the drive
	dir   bool   // the path ends with a slash
}

func (t target) name() string { return path.Base(t.rel) }
func (t target) parent() string {
	if p := path.Dir(t.rel); p != "." {
		return p
	}
	return ""
}

func inside(p string) (string, bool) {
	p = strings.Trim(p, "/")
	if p == "" {
		return "", true
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", false
		}
	}
	return p, true
}

// fixed reports whether rel is a bucket or a share of a drive that starts
// above them.
func (s *Service) fixed(t target, rel string) bool {
	if !kinds[t.drive.Type].container || strings.Contains(rel, "/") {
		return false
	}
	_, o, err := s.drives.store.Options(t.drive.ID)
	return err == nil && o[rootKey] == ""
}

func (s *Service) files(w http.ResponseWriter, r *http.Request, raw string) {
	name, rest, _ := strings.Cut(raw, "/")
	d, ok := s.drives.store.Find(name)
	if !ok {
		fail(w, 404, "没有这个网盘")
		return
	}
	rel, ok := inside(rest)
	if !ok {
		fail(w, 400, "路径无效")
		return
	}
	t := target{drive: d, rel: rel, dir: rel == "" || strings.HasSuffix(raw, "/")}
	q := r.URL.Query()
	if r.Method == "GET" || r.Method == "HEAD" {
		if q.Has("upload") {
			s.uploaded(w, t)
		} else {
			s.read(w, r, t)
		}
		return
	}
	if d.Mode != "rw" {
		fail(w, 403, "此网盘设为只读")
		return
	}
	if rel == "" {
		fail(w, 400, "路径无效")
		return
	}
	if s.fixed(t, rel) {
		fail(w, 400, "这一层是存储桶或共享，请进入其中再操作")
		return
	}
	switch {
	case r.Method == "PUT":
		s.upload(w, r, t)
	case r.Method == "POST" && q.Get("op") == "mkdir":
		s.mkdir(w, r, t)
	case r.Method == "POST" && q.Get("op") == "move":
		s.move(w, r, t, q.Get("to"))
	case r.Method == "POST":
		fail(w, 400, "未知操作")
	case r.Method == "DELETE":
		s.remove(w, r, t)
	default:
		fail(w, 405, "method not allowed")
	}
}

func (s *Service) read(w http.ResponseWriter, r *http.Request, t target) {
	ctx, cancel := context.WithTimeout(r.Context(), readLimit)
	defer cancel()
	f, err := s.drives.Fs(ctx, t.drive.ID)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	if !t.dir {
		o, err := f.NewObject(ctx, t.rel)
		if err == nil {
			s.note(t.drive.ID, nil)
			s.content(w, r, t, o)
			return
		}
		if !errors.Is(err, fs.ErrorObjectNotFound) && !errors.Is(err, fs.ErrorIsDir) && !errors.Is(err, fs.ErrorNotAFile) {
			s.driveFailed(w, t.drive.ID, err)
			return
		}
	}
	list, err := f.List(ctx, t.rel)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	s.note(t.drive.ID, nil)
	out := []entry{}
	for _, e := range list {
		_, dir := e.(fs.Directory)
		x := entry{Name: path.Base(e.Remote()), Dir: dir, Size: max(e.Size(), 0)}
		// Buckets have no time of change; rclone fills in odd values.
		if m := e.ModTime(ctx); m.Year() > 1971 && !(dir && time.Since(m) < time.Second) {
			x.Modified = m.UnixMilli()
		}
		out = append(out, x)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	writeJSON(w, 200, out)
}

// span parses a Range header with a single range. ok is false when the
// whole file is to be sent, start is -1 when the range cannot be met.
func span(header string, size int64) (start, end int64, ok bool) {
	spec, found := strings.CutPrefix(header, "bytes=")
	from, to, dash := strings.Cut(strings.TrimSpace(spec), "-")
	if !found || !dash || strings.Contains(spec, ",") || size < 0 {
		return 0, 0, false
	}
	a, errA := strconv.ParseInt(from, 10, 64)
	b, errB := strconv.ParseInt(to, 10, 64)
	switch {
	case from == "" && errB == nil && b >= 0:
		if b == 0 || size == 0 {
			return -1, 0, true
		}
		return max(size-b, 0), size - 1, true
	case errA != nil || a < 0 || (to != "" && (errB != nil || b < a)):
		return 0, 0, false
	case a >= size:
		return -1, 0, true
	case to == "":
		return a, size - 1, true
	}
	return a, min(b, size-1), true
}

// content sends a file. It is opened before the headers go out, so that a
// failure can still be reported.
func (s *Service) content(w http.ResponseWriter, r *http.Request, t target, o fs.Object) {
	size := o.Size()
	h := w.Header()
	ct := mime.TypeByExtension(path.Ext(t.rel))
	if ct == "" {
		ct = "application/octet-stream"
	}
	h.Set("Content-Type", ct)
	h.Set("Cache-Control", "no-store")
	modified := o.ModTime(r.Context()).UTC().Format(http.TimeFormat)
	h.Set("Last-Modified", modified)
	code, length := 200, size
	var opts []fs.OpenOption
	if size >= 0 {
		h.Set("Accept-Ranges", "bytes")
		if v := r.Header.Get("If-Range"); v == "" || v == modified {
			if start, end, ok := span(r.Header.Get("Range"), size); ok && start < 0 {
				h.Set("Content-Range", "bytes */"+strconv.FormatInt(size, 10))
				fail(w, 416, "范围无效")
				return
			} else if ok {
				code, length = 206, end-start+1
				h.Set("Content-Range", "bytes "+strconv.FormatInt(start, 10)+"-"+strconv.FormatInt(end, 10)+"/"+strconv.FormatInt(size, 10))
				opts = append(opts, &fs.RangeOption{Start: start, End: end})
			}
		}
		h.Set("Content-Length", strconv.FormatInt(length, 10))
	}
	if r.Method == "HEAD" || length == 0 {
		w.WriteHeader(code)
		return
	}
	in, err := o.Open(r.Context(), opts...)
	if err != nil {
		for _, k := range []string{"Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified"} {
			h.Del(k)
		}
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	defer in.Close()
	w.WriteHeader(code)
	var src io.Reader = in
	if length >= 0 {
		src = io.LimitReader(in, length)
	}
	n, err := io.Copy(w, src)
	if err != nil || (length >= 0 && n < length) {
		// A short body would look complete to some clients.
		panic(http.ErrAbortHandler)
	}
}

// what is at a path: an object, a folder or nothing.
func stat(ctx context.Context, f fs.Fs, rel string) (o fs.Object, dir bool, err error) {
	o, err = f.NewObject(ctx, rel)
	if err == nil {
		return o, false, nil
	}
	if !errors.Is(err, fs.ErrorObjectNotFound) && !errors.Is(err, fs.ErrorIsDir) && !errors.Is(err, fs.ErrorNotAFile) {
		return nil, false, err
	}
	up := path.Dir(rel)
	if up == "." {
		up = ""
	}
	// Listing the folder above works for all kinds: S3 answers a listing of
	// a missing folder like one of an empty folder.
	list, err := f.List(ctx, up)
	if errors.Is(err, fs.ErrorDirNotFound) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	for _, e := range list {
		if _, ok := e.(fs.Directory); ok && e.Remote() == rel {
			return nil, true, nil
		}
	}
	return nil, false, nil
}

// slow runs a change that may outlast the request. The change goes on after
// the answer "pending".
func (s *Service) slow(w http.ResponseWriter, id string, done map[string]bool, run func(context.Context) error) {
	result := make(chan error, 1)
	go func() {
		err := run(context.Background())
		s.note(id, err)
		result <- err
	}()
	select {
	case err := <-result:
		if err != nil {
			s.driveFailed(w, id, err)
			return
		}
		writeJSON(w, 200, done)
	case <-time.After(slowLimit):
		writeJSON(w, 202, map[string]bool{"pending": true})
	}
}

func (s *Service) mkdir(w http.ResponseWriter, r *http.Request, t target) {
	if !validName(t.name()) {
		fail(w, 400, "名称无效")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), readLimit)
	defer cancel()
	f, err := s.drives.Fs(ctx, t.drive.ID)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	o, dir, err := stat(ctx, f, t.rel)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	if o != nil || dir {
		fail(w, 412, "目标已存在")
		return
	}
	if err := f.Mkdir(ctx, t.rel); err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	writeJSON(w, 201, map[string]bool{"created": true})
}

// move renames within the same drive. to is a path inside the drive.
func (s *Service) move(w http.ResponseWriter, r *http.Request, t target, to string) {
	dest, ok := inside(to)
	if !ok || dest == "" || s.fixed(t, dest) {
		fail(w, 400, "路径无效")
		return
	}
	if strings.HasPrefix(dest+"/", t.rel+"/") {
		fail(w, 400, "不能移到自身之内")
		return
	}
	if !validName(path.Base(dest)) {
		fail(w, 400, "名称无效")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), readLimit)
	defer cancel()
	f, err := s.drives.Fs(ctx, t.drive.ID)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	src, dir, err := stat(ctx, f, t.rel)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	if src == nil && !dir {
		fail(w, 404, "文件不存在")
		return
	}
	old, oldDir, err := stat(ctx, f, dest)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	// Servers that ignore case find the file itself under the new name.
	if (old != nil || oldDir) && !strings.EqualFold(dest, t.rel) {
		fail(w, 412, "目标已存在")
		return
	}
	s.slow(w, t.drive.ID, map[string]bool{"moved": true}, func(ctx context.Context) error {
		if dir {
			return operations.DirMove(ctx, f, t.rel, dest)
		}
		_, err := operations.Move(ctx, f, nil, dest, src)
		return err
	})
}

// remove deletes: into PikPak's own trash, for good on the other kinds.
func (s *Service) remove(w http.ResponseWriter, r *http.Request, t target) {
	ctx, cancel := context.WithTimeout(r.Context(), readLimit)
	defer cancel()
	f, err := s.drives.Fs(ctx, t.drive.ID)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	o, dir, err := stat(ctx, f, t.rel)
	if err != nil {
		s.driveFailed(w, t.drive.ID, err)
		return
	}
	if o == nil && !dir {
		fail(w, 404, "文件不存在")
		return
	}
	s.slow(w, t.drive.ID, map[string]bool{"deleted": true}, func(ctx context.Context) error {
		if dir {
			return operations.Purge(ctx, f, t.rel)
		}
		return o.Remove(ctx)
	})
}
