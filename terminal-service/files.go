package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

// Files of a server go over a second ssh connection beside the terminal, as
// SFTP on its pipes. What ssh asks (the password, whether this is the right
// server) it asks in a terminal of its own, which the view shows: nothing
// here reads or keeps a password.

const (
	marker     = "AnyPath-files"
	entryLimit = 5000
	partLimit  = 4 << 20
)

// staleTime is how long an upload waits for more from a view that has gone.
var staleTime = time.Minute

// filesCommand finds the server's own SFTP program, and the shell in the
// kept session, whose folder is where the user is. No double quotes: see
// arguments. x: a word starting with # is a comment.
func (h Host) filesCommand(slot int) string {
	at := "p="
	if h.Keep {
		at = "p=$(tmux display-message -p -t =" + keepName(slot) + ": x#{pane_pid} 2>/dev/null)"
	}
	return "exec sh -c '" + at + "; for f in /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server /usr/libexec/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/ssh/sftp-server /usr/lib64/ssh/sftp-server /usr/local/libexec/sftp-server /usr/lib/sftp-server; do" +
		" [ -x $f ] && echo " + marker + " $p && exec $f; done; echo " + marker + " none'"
}

// link is the connection for the files of one terminal.
type link struct {
	prompt *session // where ssh asks
	in     io.WriteCloser
	out    io.ReadCloser
	ready  chan struct{} // closed when it works, or never will
	gone   chan struct{} // closed when the connection is lost
	turn   sync.Mutex    // one transfer at a time

	// Set before ready is closed.
	client *sftp.Client
	shell  string // process on the server, "" if unknown
	home   string
	err    error
}

func (l *link) settled() bool {
	select {
	case <-l.ready:
		return true
	default:
		return false
	}
}

func (l *link) dead() bool {
	select {
	case <-l.prompt.done:
		return true
	case <-l.gone:
		return true
	default:
		return l.settled() && l.err != nil
	}
}

func (l *link) close() {
	l.in.Close()
	l.prompt.End()
	l.out.Close()
}

func (l *link) begin() {
	defer close(l.ready)
	l.err = errors.New("没有连上服务器")
	in := bufio.NewReader(l.out)
	// Before the marker comes what start-up files of the account print.
	for {
		line, err := in.ReadString('\n')
		if err != nil {
			return
		}
		word, rest, _ := strings.Cut(strings.TrimSpace(line), " ")
		if word != marker {
			continue
		}
		if rest == "none" {
			l.err = errors.New("这台服务器上没有 sftp-server，不能传文件")
			return
		}
		if p := strings.TrimPrefix(rest, "x"); p != "" && !strings.ContainsFunc(p, func(r rune) bool { return r < '0' || r > '9' }) {
			l.shell = p
		}
		break
	}
	c, err := sftp.NewClientPipe(in, l.in, sftp.UseConcurrentWrites(true))
	if err == nil {
		l.home, err = c.RealPath(".")
	}
	if err != nil {
		l.err = errors.New("服务器的文件传输没有响应")
		return
	}
	l.client, l.err = c, nil
	go func() {
		c.Wait()
		close(l.gone)
	}()
}

// files gives the connection of a terminal, a new one if there is none.
func (s *Service) files(x *session) (*link, error) {
	h := x.shell.host
	if h == nil {
		return nil, errors.New("只能和远程服务器传文件")
	}
	s.linking.Lock()
	defer s.linking.Unlock()
	s.mu.Lock()
	old := s.links[x.id]
	s.mu.Unlock()
	if old != nil && !old.dead() {
		return old, nil
	}
	path, args, err := sshCommand(append(h.options(), "-T", "--", h.Address, h.filesCommand(x.shell.slot)))
	if err != nil {
		return nil, err
	}
	sh := shell{ID: h.ID, Name: h.label(), path: path, args: args, host: h}
	home, _ := os.UserHomeDir()
	t, in, out, err := startPiped(sh, home, environment(s.env, sh, ""), 80, 8)
	if err != nil {
		return nil, errors.New("无法启动 ssh：" + err.Error())
	}
	l := &link{in: in, out: out, ready: make(chan struct{}), gone: make(chan struct{})}
	l.prompt = newSession(sh, home, false, t, func(*session, bilingual) {}, s.after)
	go l.begin()
	s.mu.Lock()
	open := slices.Contains(s.sessions, x)
	if open {
		s.links[x.id] = l
	}
	s.mu.Unlock()
	if old != nil {
		go old.close()
	}
	if !open {
		go l.close()
		return nil, errors.New("终端已关闭")
	}
	return l, nil
}

// linked is a connection that works.
func (s *Service) linked(id string) (*link, error) {
	s.mu.Lock()
	l := s.links[id]
	s.mu.Unlock()
	if l == nil || !l.settled() || l.dead() {
		return nil, errors.New("和服务器的连接已断开，请重新打开文件窗口")
	}
	return l, nil
}

type linkState struct {
	Prompt string `json:"prompt"` // session in which ssh asks
	Ready  bool   `json:"ready"`
	Error  string `json:"error"`
}

func (s *Service) connectFiles(ctx context.Context, x *session, wait bool) (linkState, error) {
	var l *link
	var err error
	if wait {
		// Only what "files" began: a wait never connects again by itself.
		s.mu.Lock()
		l = s.links[x.id]
		s.mu.Unlock()
		if l == nil {
			err = errors.New("终端已关闭")
		}
	} else {
		l, err = s.files(x)
	}
	if err != nil {
		return linkState{}, err
	}
	if wait {
		select {
		case <-l.ready:
		case <-ctx.Done():
		case <-time.After(readWait):
		}
	}
	st := linkState{Prompt: l.prompt.id}
	if l.settled() {
		if st.Ready = l.err == nil; !st.Ready {
			st.Error = l.err.Error()
		}
	}
	return st, nil
}

// resolve turns what the user wrote, or a name selected in the terminal,
// into a path. where is the folder the terminal's title shows, if any.
func (l *link) resolve(p, where string) string {
	if strings.HasPrefix(p, "/") {
		return path.Clean(p)
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		return path.Join(l.home, p[1:])
	}
	return path.Join(l.at(where), p)
}

func (l *link) at(where string) string {
	if l.shell != "" {
		if d, err := l.client.ReadLink("/proc/" + l.shell + "/cwd"); err == nil && strings.HasPrefix(d, "/") {
			return d
		}
	}
	if where == "~" || strings.HasPrefix(where, "~/") {
		where = path.Join(l.home, where[1:])
	}
	if strings.HasPrefix(where, "/") {
		if fi, err := l.client.Stat(where); err == nil && fi.IsDir() {
			return where
		}
	}
	return l.home
}

type entry struct {
	Name string `json:"name"`
	Dir  bool   `json:"dir"`
	Size int64  `json:"size"`
	Time int64  `json:"time"`
}

type listing struct {
	Path    string  `json:"path"`
	Entries []entry `json:"entries"`
	File    string  `json:"file,omitempty"` // the path was this file in the folder
	More    bool    `json:"more"`
}

func (l *link) list(p string) (listing, error) {
	out := listing{Path: p, Entries: []entry{}}
	fi, err := l.client.Stat(p)
	if err != nil {
		return out, said(err, p)
	}
	if !fi.IsDir() {
		out.Path, out.File = path.Dir(p), path.Base(p)
	}
	all, err := l.client.ReadDir(out.Path)
	if err != nil {
		return out, said(err, out.Path)
	}
	for _, f := range all {
		// A name that is no text could not be asked for again.
		if !utf8.ValidString(f.Name()) {
			continue
		}
		if len(out.Entries) == entryLimit {
			out.More = true
			break
		}
		e := entry{f.Name(), f.IsDir(), f.Size(), f.ModTime().Unix()}
		if f.Mode()&fs.ModeSymlink != 0 {
			if to, err := l.client.Stat(path.Join(out.Path, f.Name())); err == nil {
				e.Dir, e.Size = to.IsDir(), to.Size()
			}
		}
		out.Entries = append(out.Entries, e)
	}
	slices.SortFunc(out.Entries, func(a, b entry) int {
		if a.Dir != b.Dir {
			if a.Dir {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

// said puts an error in the user's words.
func said(err error, p string) error {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return errors.New("服务器上没有 " + p)
	case errors.Is(err, fs.ErrPermission):
		return errors.New("没有权限访问 " + p)
	case errors.Is(err, context.Canceled):
		return errors.New("已取消")
	case errors.Is(err, sftp.ErrSSHFxConnectionLost), errors.Is(err, io.ErrClosedPipe), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, os.ErrClosed):
		return errors.New("和服务器的连接已断开")
	}
	var e *sftp.StatusError
	if errors.As(err, &e) {
		return errors.New("服务器拒绝了操作，可能是空间不足或没有权限：" + p)
	}
	return err
}

// transfer is a file on its way. An upload is first taken over from the
// view, so that it goes on when the user turns to another page.
type transfer struct {
	id, session string
	name        string
	up          bool
	size        int64
	target      string // on the server for uploads, else here
	from        string // on the server for downloads
	l           *link
	ctx         context.Context
	stop        context.CancelFunc

	mu    sync.Mutex
	part  *os.File // what the view has sent
	got   int64
	fed   time.Time
	state string // reading, waiting, moving, done or failed
	moved int64
	err   string
}

type transferView struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Up    bool   `json:"up"`
	Size  int64  `json:"size"`
	Moved int64  `json:"moved"`
	State string `json:"state"`
	Error string `json:"error"`
	To    string `json:"to"`
}

func (t *transfer) view() transferView {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.moved
	if t.state == "reading" {
		n = t.got
	}
	return transferView{t.id, t.name, t.up, t.size, n, t.state, t.err, t.target}
}

func (t *transfer) over() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.state == "done" || t.state == "failed"
}

func (t *transfer) set(state string) {
	t.mu.Lock()
	t.state = state
	t.mu.Unlock()
}

func (t *transfer) finish(err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == "done" || t.state == "failed" {
		return
	}
	if t.part != nil {
		t.part.Close()
		os.Remove(t.part.Name())
		t.part = nil
	}
	if t.state = "done"; err != nil {
		t.state = "failed"
		if t.err = said(err, t.name).Error(); t.ctx.Err() != nil {
			t.err = "已取消"
		}
	}
	t.stop()
}

// Write and Read count what passes, and end it when cancelled.
type passing struct {
	t *transfer
	w io.Writer
	r io.Reader
}

func (p passing) count(n int, err error) (int, error) {
	p.t.mu.Lock()
	p.t.moved += int64(n)
	p.t.mu.Unlock()
	if p.t.ctx.Err() != nil {
		return n, context.Canceled
	}
	return n, err
}
func (p passing) Write(b []byte) (int, error) { return p.count(p.w.Write(b)) }
func (p passing) Read(b []byte) (int, error)  { return p.count(p.r.Read(b)) }

func (s *Service) newTransfer(x *session, l *link) *transfer {
	t := &transfer{id: newID(), session: x.id, l: l, state: "waiting", fed: time.Now()}
	t.ctx, t.stop = context.WithCancel(context.Background())
	return t
}

func (s *Service) addTransfer(t *transfer) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.transfers) >= 200 {
		// The oldest that is over makes room.
		i := slices.IndexFunc(s.transfers, (*transfer).over)
		if i < 0 {
			t.stop()
			return errors.New("同时传输的文件太多，请等一些完成")
		}
		s.transfers = slices.Delete(s.transfers, i, i+1)
	}
	s.transfers = append(s.transfers, t)
	return nil
}

func plainName(n string) bool {
	return n != "" && n != "." && n != ".." && len(n) <= 255 && utf8.ValidString(n) && !strings.ContainsAny(n, "/\x00")
}

// upload prepares to take a file from the view. It says so if there is one
// of that name.
func (s *Service) upload(x *session, l *link, r request) (any, error) {
	if !plainName(r.Name) || !strings.HasPrefix(r.Dir, "/") || r.Size < 0 {
		return nil, errors.New("请求无效")
	}
	dir := path.Clean(r.Dir)
	fi, err := l.client.Stat(dir)
	if err != nil {
		return nil, said(err, dir)
	}
	if !fi.IsDir() {
		return nil, errors.New("不是文件夹：" + dir)
	}
	target := path.Join(dir, r.Name)
	if fi, err := l.client.Stat(target); err == nil {
		if fi.IsDir() {
			return nil, errors.New("已有同名的文件夹：" + r.Name)
		}
		if !r.Replace {
			return map[string]bool{"exists": true}, nil
		}
	}
	if err := os.MkdirAll(s.parts, 0700); err != nil {
		return nil, err
	}
	f, err := os.CreateTemp(s.parts, "up-")
	if err != nil {
		return nil, errors.New("无法写入临时文件：" + err.Error())
	}
	t := s.newTransfer(x, l)
	t.name, t.up, t.size, t.target, t.part, t.state = r.Name, true, r.Size, target, f, "reading"
	if err := s.addTransfer(t); err != nil {
		f.Close()
		os.Remove(f.Name())
		return nil, err
	}
	go t.watch()
	return t.view(), nil
}

// watch gives up an upload whose view went away while sending it.
func (t *transfer) watch() {
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-time.After(staleTime / 10):
		}
		t.mu.Lock()
		reading, stale := t.state == "reading", time.Since(t.fed) > staleTime
		t.mu.Unlock()
		if !reading {
			return
		}
		if stale {
			t.finish(errors.New("读取文件时离开了终端页面，没有传完"))
			return
		}
	}
}

func (t *transfer) feed(r request) error {
	b, err := base64.StdEncoding.DecodeString(r.Data)
	if err != nil || len(b) > partLimit {
		return errors.New("请求无效")
	}
	t.mu.Lock()
	if t.state != "reading" {
		defer t.mu.Unlock()
		return errors.New("传输已结束")
	}
	if r.At != t.got || t.got+int64(len(b)) > t.size {
		t.mu.Unlock()
		err := errors.New("文件在读取时变了，请重试")
		t.finish(err)
		return err
	}
	if _, err = t.part.Write(b); err != nil {
		t.mu.Unlock()
		err = errors.New("无法写入临时文件：" + err.Error())
		t.finish(err)
		return err
	}
	t.got += int64(len(b))
	t.fed = time.Now()
	whole := t.got == t.size
	if whole {
		t.state = "waiting"
	}
	t.mu.Unlock()
	if whole {
		go t.run(t.send)
	}
	return nil
}

func (t *transfer) run(work func() error) {
	t.l.turn.Lock()
	defer t.l.turn.Unlock()
	if err := t.ctx.Err(); err != nil {
		t.finish(err)
		return
	}
	t.set("moving")
	t.finish(work())
}

// send writes beside the target and then takes its place, so that nothing
// half done is ever found under the name.
func (t *transfer) send() error {
	c := t.l.client
	if _, err := t.part.Seek(0, io.SeekStart); err != nil {
		return err
	}
	target := t.target
	old, err := c.Stat(target)
	if err == nil {
		// Behind a link, the file it names.
		if p, err := c.RealPath(target); err == nil {
			target = p
		}
	}
	part := path.Join(path.Dir(target), ".anypath-"+t.id)
	f, err := c.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return said(err, path.Dir(target))
	}
	_, err = f.ReadFromWithConcurrency(passing{t: t, r: t.part}, 64)
	if e := f.Close(); err == nil {
		err = e
	}
	if err == nil {
		var fi os.FileInfo
		if fi, err = c.Stat(part); err == nil && fi.Size() != t.size {
			err = errors.New("服务器上的大小不对，可能空间不足")
		}
	}
	if err == nil && old != nil {
		c.Chmod(part, old.Mode().Perm())
	}
	if err == nil {
		if err = c.PosixRename(part, target); err != nil && old == nil {
			err = c.Rename(part, target)
		}
	}
	if err != nil {
		c.Remove(part)
	}
	return err
}

// localName is a name any system takes.
func localName(n string) string {
	n = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, n)
	n = strings.TrimRight(n, ". ")
	stem, _, _ := strings.Cut(strings.ToUpper(n), ".")
	if n == "" || slices.Contains([]string{"CON", "PRN", "AUX", "NUL"}, stem) ||
		len(stem) == 4 && (strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) {
		n = "_" + n
	}
	return n
}

// place makes a file of a name not taken yet.
func place(dir, name string) (*os.File, error) {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	if stem == "" {
		stem, ext = name, ""
	}
	for n := 0; ; n++ {
		try := name
		if n > 0 {
			try = stem + " (" + strconv.Itoa(n) + ")" + ext
		}
		f, err := os.OpenFile(filepath.Join(dir, try), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
		if err == nil || !errors.Is(err, fs.ErrExist) || n == 999 {
			return f, err
		}
	}
}

func (s *Service) download(x *session, l *link, r request) (any, error) {
	p := r.Path
	if !strings.HasPrefix(p, "/") {
		return nil, errors.New("请求无效")
	}
	dir := s.saveDir()
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		return nil, errors.New("保存位置不存在：" + dir)
	}
	fi, err := l.client.Stat(p)
	if err != nil {
		return nil, said(err, p)
	}
	if !fi.Mode().IsRegular() {
		return nil, errors.New("只能下载文件：" + path.Base(p))
	}
	t := s.newTransfer(x, l)
	t.name, t.size, t.from, t.target = path.Base(p), fi.Size(), p, dir
	if err := s.addTransfer(t); err != nil {
		return nil, err
	}
	go t.run(t.fetch)
	return t.view(), nil
}

func (t *transfer) fetch() error {
	from, err := t.l.client.Open(t.from)
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := place(t.target, localName(t.name))
	if err != nil {
		return errors.New("无法保存到 " + t.target + "：" + err.Error())
	}
	t.mu.Lock()
	t.target = to.Name()
	t.mu.Unlock()
	_, err = from.WriteTo(passing{t: t, w: to})
	if e := to.Close(); err == nil {
		err = e
	}
	if err != nil {
		os.Remove(to.Name())
	}
	return err
}

// saveDir is where downloads go.
func (s *Service) saveDir() string {
	s.mu.Lock()
	dir := s.settings.Save
	s.mu.Unlock()
	if dir != "" {
		return dir
	}
	home, _ := os.UserHomeDir()
	if d := filepath.Join(home, "Downloads"); isDir(d) {
		return d
	}
	return home
}

func isDir(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

func (s *Service) transferring(session string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.ContainsFunc(s.transfers, func(t *transfer) bool { return t.session == session && !t.over() })
}

// unlink ends what belongs to a terminal that closes.
func (s *Service) unlink(id string) {
	s.mu.Lock()
	l := s.links[id]
	delete(s.links, id)
	list := slices.Clone(s.transfers)
	s.mu.Unlock()
	for _, t := range list {
		if t.session == id && !t.over() {
			t.stop()
			t.mu.Lock()
			reading := t.state == "reading"
			t.mu.Unlock()
			if reading {
				t.finish(context.Canceled)
			}
		}
	}
	if l != nil {
		l.close()
	}
}

func (s *Service) transferOperation(name string, r request) (any, error) {
	s.mu.Lock()
	list := slices.Clone(s.transfers)
	s.mu.Unlock()
	if name == "transfers" {
		out := []transferView{}
		for _, t := range list {
			out = append(out, t.view())
		}
		return map[string]any{"transfers": out, "save": s.saveDir()}, nil
	}
	if name == "transfers-clear" {
		s.mu.Lock()
		s.transfers = slices.DeleteFunc(s.transfers, (*transfer).over)
		s.mu.Unlock()
		return ok, nil
	}
	i := slices.IndexFunc(list, func(t *transfer) bool { return t.id == r.Transfer })
	if i < 0 {
		return nil, errors.New("传输已结束")
	}
	t := list[i]
	switch name {
	case "upload-part":
		return ok, t.feed(r)
	case "transfer-cancel":
		t.mu.Lock()
		waits := t.state == "reading" || t.state == "waiting"
		t.mu.Unlock()
		t.stop()
		if waits {
			t.finish(context.Canceled)
		}
		return ok, nil
	case "transfer-show":
		if t.up || !t.over() {
			return nil, errors.New("请求无效")
		}
		return ok, browse(filepath.Dir(t.view().To))
	}
	return nil, errors.New("not found")
}

func (s *Service) filesOperation(ctx context.Context, name string, x *session, r request) (any, error) {
	switch name {
	case "files":
		return s.connectFiles(ctx, x, false)
	case "files-ready":
		return s.connectFiles(ctx, x, true)
	}
	l, err := s.linked(x.id)
	if err != nil {
		return nil, err
	}
	switch name {
	case "files-list":
		return l.list(l.resolve(r.Path, r.Dir))
	case "upload":
		return s.upload(x, l, r)
	case "download":
		return s.download(x, l, r)
	}
	return nil, errors.New("not found")
}
