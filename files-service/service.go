package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Service answers the device program: /svc/files/v1/... from the account's
// other devices and /local/... from the settings view on this machine. The
// device program adds the token; nothing else reaches the program.
type Service struct {
	store   *Store
	parts   *parts
	token   string
	now     func() time.Time
	watches *watchHub
	syncs   *syncManager
}

func NewService(data, token string) *Service {
	return &Service{store: NewStore(data), parts: &parts{file: data + "/parts.json"}, token: token, now: time.Now, watches: &watchHub{}, syncs: newSyncManager(data)}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		fail(w, 403, "forbidden")
		return
	}
	switch p := r.URL.Path; {
	case p == "/svc/files/v1" || p == "/svc/files/v1/":
		s.shares(w, r)
	case strings.HasPrefix(p, "/svc/files/v1/"):
		s.files(w, r, strings.TrimPrefix(p, "/svc/files/v1/"))
	case strings.HasPrefix(p, "/local/"):
		s.local(w, r, strings.TrimPrefix(p, "/local/"))
	default:
		fail(w, 404, "not found")
	}
}

func (s *Service) shares(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		fail(w, 405, "method not allowed")
		return
	}
	out := []map[string]string{}
	for _, sh := range s.store.List() {
		out = append(out, map[string]string{"name": sh.Name, "mode": sh.Mode})
	}
	writeJSON(w, 200, out)
}

type entry struct {
	Name     string `json:"name"`
	Dir      bool   `json:"dir,omitempty"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"` // unix milliseconds
}

// target is a request path resolved to a share and a path inside it.
type target struct {
	share Share
	rel   string // "." for the share root
	name  string // last segment, "" for the root
}

var (
	errOutside = errors.New("路径超出共享目录")
	errHidden  = errors.New("not found")
)

func resolve(store *Store, raw string) (target, error) {
	segs := strings.Split(strings.TrimSuffix(raw, "/"), "/")
	for _, seg := range segs {
		if seg == ".." || seg == "." || strings.Contains(seg, `\`) {
			return target{}, errOutside
		}
		if seg == "" || internal(seg) {
			return target{}, errHidden
		}
	}
	sh, ok := store.Find(segs[0])
	if !ok {
		return target{}, errHidden
	}
	t := target{share: sh, rel: ".", name: ""}
	if len(segs) > 1 {
		t.rel = strings.Join(segs[1:], "/")
		t.name = segs[len(segs)-1]
	}
	return t, nil
}

// status maps file system errors: missing is 404, anything that would
// leave the share (.., symbolic links outside) is 403.
func status(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errHidden), errors.Is(err, fs.ErrNotExist):
		fail(w, 404, "文件不存在")
	case errors.Is(err, errOutside):
		fail(w, 403, "路径超出共享目录")
	default:
		// os.Root refuses paths escaping the share.
		fail(w, 403, "无法访问："+strings.TrimPrefix(err.Error(), "openat "))
	}
}

func (s *Service) files(w http.ResponseWriter, r *http.Request, raw string) {
	t, err := resolve(s.store, raw)
	if err != nil {
		status(w, err)
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" && t.share.Mode != "rw" {
		fail(w, 403, "只读共享")
		return
	}
	root, err := os.OpenRoot(t.share.Path)
	if err != nil {
		fail(w, 503, "共享目录不可用")
		return
	}
	defer root.Close()
	q := r.URL.Query()
	switch r.Method {
	case "GET", "HEAD":
		switch {
		case q.Has("upload"):
			s.uploaded(w, root, t)
		case q.Has("tree"):
			s.tree(w, root, t)
		case q.Has("watch"):
			s.watch(w, r, t)
		default:
			s.read(w, r, root, t)
		}
	case "PUT":
		s.upload(w, r, root, t)
	case "POST":
		switch q.Get("op") {
		case "mkdir":
			s.mkdir(w, root, t)
		case "move":
			s.move(w, root, t, q.Get("to"))
		default:
			fail(w, 400, "未知操作")
		}
	case "DELETE":
		if t.rel == "." {
			fail(w, 400, "不能删除共享本身")
			return
		}
		if _, err := root.Lstat(t.rel); err != nil {
			status(w, err)
			return
		}
		if err := toTrash(root, t.rel, r.Header.Get("X-AnyPath-Peer"), s.now()); err != nil {
			status(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"trashed": true})
	default:
		fail(w, 405, "method not allowed")
	}
}

func (s *Service) read(w http.ResponseWriter, r *http.Request, root *os.Root, t target) {
	fi, err := root.Stat(t.rel)
	if err != nil {
		status(w, err)
		return
	}
	if fi.IsDir() {
		d, err := root.Open(t.rel)
		if err != nil {
			status(w, err)
			return
		}
		names, _ := d.Readdirnames(-1)
		d.Close()
		out := []entry{}
		for _, n := range names {
			if internal(n) {
				continue
			}
			// Links that leave the share are not shown.
			e, err := root.Stat(path.Join(t.rel, n))
			if err != nil {
				continue
			}
			out = append(out, entry{Name: n, Dir: e.IsDir(), Size: e.Size(), Modified: e.ModTime().UnixMilli()})
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, out)
		return
	}
	f, err := root.Open(t.rel)
	if err != nil {
		status(w, err)
		return
	}
	defer f.Close()
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, t.name, fi.ModTime(), f)
}

func parent(rel string) string { return path.Dir(rel) }

func (s *Service) partPath(t target) string {
	return path.Join(parent(t.rel), partName(t.name))
}

func (s *Service) uploaded(w http.ResponseWriter, root *os.Root, t target) {
	if t.rel == "." {
		fail(w, 400, "路径无效")
		return
	}
	var n int64
	if fi, err := root.Lstat(s.partPath(t)); err == nil {
		n = fi.Size()
	}
	writeJSON(w, 200, map[string]int64{"offset": n})
}

func number(v string) (int64, bool) {
	n, err := strconv.ParseInt(v, 10, 64)
	return n, err == nil && n >= 0 && n <= 1<<42
}

// upload writes one part at ?offset=N of a file of ?size=M. Parts land in a
// hidden file next to the target; the last part renames it into place, so
// the target never holds a partial file. An existing target goes to the
// trash first unless the request says If-None-Match: *.
func (s *Service) upload(w http.ResponseWriter, r *http.Request, root *os.Root, t target) {
	q := r.URL.Query()
	offset, ok1 := number(q.Get("offset"))
	size, ok2 := number(q.Get("size"))
	if t.rel == "." || !ok1 || !ok2 || offset > size {
		fail(w, 400, "参数无效")
		return
	}
	if !validName(t.name) {
		fail(w, 400, "文件名无效")
		return
	}
	if fi, err := root.Stat(parent(t.rel)); err != nil || !fi.IsDir() {
		if err == nil {
			err = fs.ErrNotExist
		}
		status(w, err)
		return
	}
	keep := r.Header.Get("If-None-Match") == "*"
	if fi, err := root.Lstat(t.rel); err == nil {
		if keep {
			fail(w, 412, "目标已存在")
			return
		}
		if fi.IsDir() {
			fail(w, 409, "同名文件夹已存在")
			return
		}
	}
	part := s.partPath(t)
	var cur int64
	if fi, err := root.Lstat(part); err == nil {
		cur = fi.Size()
	}
	flag := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if offset == 0 {
		flag |= os.O_TRUNC
		cur = 0
	} else if offset != cur {
		writeJSON(w, 409, map[string]int64{"offset": cur})
		return
	}
	f, err := root.OpenFile(part, flag, 0644)
	if err != nil {
		status(w, err)
		return
	}
	n, err := io.Copy(f, io.LimitReader(r.Body, size-offset+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	end := offset + n
	if end > size {
		root.Remove(part)
		s.parts.done(t.share.Name, part)
		fail(w, 400, "内容超过声明的大小")
		return
	}
	if err != nil {
		s.parts.touch(t.share.Name, part, s.now())
		writeJSON(w, 500, map[string]any{"offset": end, "error": "写入中断"})
		return
	}
	if end < size {
		s.parts.touch(t.share.Name, part, s.now())
		writeJSON(w, 200, map[string]any{"offset": end, "done": false})
		return
	}
	if _, err := root.Lstat(t.rel); err == nil {
		if keep {
			root.Remove(part)
			s.parts.done(t.share.Name, part)
			fail(w, 412, "目标已存在")
			return
		}
		if err := toTrash(root, t.rel, r.Header.Get("X-AnyPath-Peer"), s.now()); err != nil {
			status(w, err)
			return
		}
	}
	if err := root.Rename(part, t.rel); err != nil {
		status(w, err)
		return
	}
	s.parts.done(t.share.Name, part)
	writeJSON(w, 201, map[string]any{"offset": end, "done": true})
}

func (s *Service) mkdir(w http.ResponseWriter, root *os.Root, t target) {
	if t.rel == "." {
		fail(w, 400, "路径无效")
		return
	}
	if !validName(t.name) {
		fail(w, 400, "文件名无效")
		return
	}
	if _, err := root.Lstat(t.rel); err == nil {
		fail(w, 412, "目标已存在")
		return
	}
	if err := root.Mkdir(t.rel, 0755); err != nil {
		status(w, err)
		return
	}
	writeJSON(w, 201, map[string]bool{"created": true})
}

// move renames within the same share. to is a path inside the share.
func (s *Service) move(w http.ResponseWriter, root *os.Root, t target, to string) {
	if t.rel == "." || to == "" {
		fail(w, 400, "路径无效")
		return
	}
	dest, err := resolve(s.store, t.share.Name+"/"+strings.TrimPrefix(to, "/"))
	if err != nil {
		status(w, err)
		return
	}
	if dest.rel == "." || dest.rel == t.rel || strings.HasPrefix(dest.rel+"/", t.rel+"/") {
		fail(w, 400, "不能移到自身之内")
		return
	}
	if !validName(dest.name) {
		fail(w, 400, "文件名无效")
		return
	}
	if _, err := root.Lstat(t.rel); err != nil {
		status(w, err)
		return
	}
	if _, err := root.Lstat(dest.rel); err == nil {
		fail(w, 412, "目标已存在")
		return
	}
	if err := root.Rename(t.rel, dest.rel); err != nil {
		status(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"moved": true})
}

// localShares is the share list for the settings view, never null: with no
// shares left the store lists nil, and the view reads its length.
func (s *Service) localShares() []Share {
	if list := s.store.List(); list != nil {
		return list
	}
	return []Share{}
}

// local is the settings channel. The device program forwards only the
// shell's requests here; nothing from the network reaches it.
func (s *Service) local(w http.ResponseWriter, r *http.Request, rest string) {
	switch {
	case rest == "shares" && r.Method == "GET":
		writeJSON(w, 200, s.localShares())
	case rest == "shares" && r.Method == "PUT":
		var list []Share
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&list); err != nil {
			fail(w, 400, "共享列表无效")
			return
		}
		if err := s.store.Save(list); err != nil {
			fail(w, 400, err.Error())
			return
		}
		writeJSON(w, 200, s.localShares())
	case rest == "sync" || strings.HasPrefix(rest, "sync/"):
		s.localSync(w, r, strings.TrimPrefix(strings.TrimPrefix(rest, "sync"), "/"))
	case rest == "trash" && r.Method == "GET":
		writeJSON(w, 200, s.Trash())
	case rest == "trash/restore" && r.Method == "POST":
		var req struct{ ID string }
		if json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req) != nil {
			fail(w, 400, "参数无效")
			return
		}
		switch err := s.Restore(req.ID); {
		case err == nil:
			writeJSON(w, 200, map[string]bool{"restored": true})
		case errors.Is(err, errNoEntry):
			fail(w, 404, err.Error())
		case errors.Is(err, errTaken):
			fail(w, 409, err.Error())
		default:
			fail(w, 500, err.Error())
		}
	default:
		fail(w, 404, "not found")
	}
}
