package main

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"golang.org/x/net/http/httpproxy"
)

// The device program waits two minutes for an answer, but sending a large
// mail takes longer. What is not done after answerIn continues as a job
// that the view asks for.
var answerIn = 20 * time.Second

const (
	jobLimit = 15 * time.Minute
	jobKept  = 10 * time.Minute
)

// Service answers the plugin's view on this computer. The device program
// adds the token; other devices reach nothing here.
type Service struct {
	token   string
	store   *Store
	broken  error // the account list could not be read
	net     network
	notify  func(id string, title, body bilingual)
	open    func(address string) error
	marks   *marks
	access  access
	uploads uploads

	mu       sync.Mutex
	boxes    map[string]*box
	watchers map[string]*watcher
	jobs     map[string]*job
	flow     *signIn
	kept     map[string]bool // files saved since the start
}

type job struct {
	done chan struct{}
	v    any
	err  error
}

func NewService(data, token string, proxy *httpproxy.Config, notify func(id string, title, body bilingual)) *Service {
	store, err := NewStore(data)
	return &Service{token: token, store: store, broken: err, net: network{proxy}, notify: notify, open: browse, marks: newMarks(data),
		boxes: map[string]*box{}, watchers: map[string]*watcher{}, jobs: map[string]*job{}, kept: map[string]bool{}}
}

// Start watches the inboxes of the saved accounts.
func (s *Service) Start() {
	for _, a := range s.store.List() {
		s.watch(a.ID)
	}
}

func (s *Service) watch(id string) {
	ctx, cancel := context.WithCancel(context.Background())
	w := &watcher{s: s, id: id, cancel: cancel, done: make(chan struct{}), status: Status{State: "connecting"}}
	s.mu.Lock()
	old := s.watchers[id]
	s.watchers[id] = w
	s.mu.Unlock()
	if old != nil {
		old.stop()
	}
	go w.run(ctx)
}

// forget ends the connections of an account.
func (s *Service) forget(id string) {
	s.mu.Lock()
	w, b := s.watchers[id], s.boxes[id]
	delete(s.watchers, id)
	delete(s.boxes, id)
	s.mu.Unlock()
	if w != nil {
		w.stop()
	}
	if b != nil {
		go b.close() // waits for what is running
	}
	s.access.drop(id)
}

func (s *Service) box(id string) *box {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.boxes[id]
	if b == nil {
		b = &box{open: func(ctx context.Context) (*imapclient.Client, error) {
			a, err := s.store.Get(id)
			if err != nil {
				return nil, err
			}
			cr, err := s.credential(ctx, a)
			if err != nil {
				return nil, err
			}
			c, err := s.net.imap(ctx, a, cr, nil)
			return c, s.failed(a, err)
		}}
		s.boxes[id] = b
	}
	return b
}

// verify signs in to both servers.
func (s *Service) verify(ctx context.Context, a Account, cr credential) error {
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	in, err := s.net.imap(ctx, a, cr, nil)
	if err != nil {
		return errors.New("收信服务器：" + explain(s.failed(a, err)).Error())
	}
	in.Logout().Wait()
	in.Close()
	out, err := s.net.smtp(ctx, a, cr)
	if err != nil {
		return errors.New("发信服务器：" + explain(s.failed(a, err)).Error())
	}
	out.Quit()
	out.Close()
	return nil
}

// save keeps a verified account and connects anew.
func (s *Service) save(a Account, x *secret) error {
	if err := s.store.Put(a, x); err != nil {
		return err
	}
	s.forget(a.ID)
	s.watch(a.ID)
	return nil
}

type accountView struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Email    string `json:"email"`
	Name     string `json:"name"`
	User     string `json:"user"`
	IMAP     Server `json:"imap"`
	SMTP     Server `json:"smtp"`
	Direct   bool   `json:"direct"`
	Quiet    bool   `json:"quiet"`
	Status
}

func (s *Service) state() any {
	list := []accountView{}
	for _, a := range s.store.List() {
		v := accountView{ID: a.ID, Provider: a.Provider, Email: a.Email, Name: a.Name, User: a.User, IMAP: a.IMAP, SMTP: a.SMTP, Direct: a.Direct, Quiet: a.Quiet}
		s.mu.Lock()
		w := s.watchers[a.ID]
		s.mu.Unlock()
		if w != nil {
			v.Status = w.get()
		}
		list = append(list, v)
	}
	out := map[string]any{"accounts": list, "providers": providers, "dir": s.store.Dir(), "proxied": s.net.proxied(), "outlook": clientID() != ""}
	if s.broken != nil {
		out["error"] = s.broken.Error()
	}
	return out
}

// request holds the fields of all operations.
type request struct {
	input
	letter  // Account among them
	ID      string
	Folder  string
	Query   string
	Offset  int
	UID     uint32
	UIDs    []uint32
	Flag    string
	On      bool
	Target  string
	Forever bool
	Images  bool
	Part    string
	Data    string
	IDs     []string
	Path    string
	URL     string
	Dir     string
}

// browse opens a page in the system browser.
var browse = openPage

var ok = map[string]bool{"ok": true}

func (s *Service) operation(ctx context.Context, name string, body []byte) (any, error) {
	var r request
	var in input
	var l letter
	// Three passes, as field names overlap between them.
	if json.Unmarshal(body, &r) != nil || json.Unmarshal(body, &in) != nil || json.Unmarshal(body, &l) != nil && (name == "send" || name == "draft") {
		return nil, errors.New("请求无效")
	}
	if s.broken != nil && name != "open" {
		return nil, s.broken
	}
	account := func() (*box, error) {
		if _, err := s.store.Get(l.Account); err != nil {
			return nil, err
		}
		if strings.ContainsFunc(r.Folder+r.Target, func(c rune) bool { return c < 0x20 }) {
			return nil, errors.New("文件夹无效")
		}
		return s.box(l.Account), nil
	}
	mails := func() (*box, error) {
		if r.Folder == "" || len(r.UIDs) == 0 || len(r.UIDs) > 500 || slices.Contains(r.UIDs, 0) {
			return nil, errors.New("请选择邮件")
		}
		return account()
	}
	switch name {
	case "account/add":
		a, err := in.account(newID())
		if err != nil {
			return nil, err
		}
		if a.Provider == microsoft {
			return nil, errors.New("Outlook 要在微软页面登录")
		}
		if in.Password = strings.TrimSpace(in.Password); in.Password == "" {
			return nil, errors.New("请填写" + findProvider(a.Provider).Secret)
		}
		if slices.ContainsFunc(s.store.List(), func(o Account) bool { return strings.EqualFold(o.Email, a.Email) }) {
			return nil, errors.New("已添加过这个邮箱")
		}
		if err := s.verify(ctx, a, credential{password: in.Password}); err != nil {
			return nil, err
		}
		return map[string]string{"id": a.ID}, s.save(a, &secret{Password: in.Password})
	case "account/edit":
		old, err := s.store.Get(r.ID)
		if err != nil {
			return nil, err
		}
		in.Provider, in.Email = old.Provider, old.Email
		a, err := in.account(old.ID)
		if err != nil {
			return nil, err
		}
		in.Password = strings.TrimSpace(in.Password)
		same := a.User == old.User && a.IMAP == old.IMAP && a.SMTP == old.SMTP && a.Direct == old.Direct
		if same && in.Password == "" {
			return ok, s.store.Put(a, nil)
		}
		if a.Provider == microsoft {
			return ok, s.save(a, nil)
		}
		// The saved password goes to no other server than it was given for.
		if in.Password == "" && (a.IMAP != old.IMAP || a.SMTP != old.SMTP) {
			return nil, errors.New("更换服务器后请重新填写密码")
		}
		x := secret{Password: in.Password}
		if x.Password == "" {
			if x, err = s.store.Secret(a.ID); err != nil {
				return nil, err
			}
		}
		if err := s.verify(ctx, a, credential{password: x.Password}); err != nil {
			return nil, err
		}
		return ok, s.save(a, &x)
	case "account/remove":
		if err := s.store.Remove(r.ID); err != nil {
			return nil, err
		}
		s.forget(r.ID)
		s.marks.set(r.ID, nil)
		return ok, nil
	case "signin":
		var a Account
		var err error
		if r.ID != "" { // again, for a saved account
			a, err = s.store.Get(r.ID)
		} else {
			in.Provider = microsoft
			if a, err = in.account(newID()); err == nil && slices.ContainsFunc(s.store.List(), func(o Account) bool { return strings.EqualFold(o.Email, a.Email) }) {
				err = errors.New("已添加过这个邮箱")
			}
		}
		if err != nil {
			return nil, err
		}
		if a.Provider != microsoft {
			return nil, errors.New("这个账号不用微软登录")
		}
		s.cancelSignIn()
		f, err := s.SignIn(a)
		if err != nil {
			return nil, err
		}
		s.mu.Lock()
		s.flow = f
		s.mu.Unlock()
		return map[string]string{"id": f.id, "account": a.ID}, nil
	case "signin/status":
		s.mu.Lock()
		f := s.flow
		s.mu.Unlock()
		if f == nil || f.id != r.ID {
			return nil, errors.New("登录已取消")
		}
		done, err := f.result()
		return map[string]bool{"done": done}, err
	case "signin/cancel":
		s.cancelSignIn()
		return ok, nil
	case "folders":
		b, err := account()
		if err != nil {
			return nil, err
		}
		return b.Folders(ctx)
	case "messages":
		b, err := account()
		if err != nil {
			return nil, err
		}
		return b.Messages(ctx, r.Folder, clip(strings.TrimSpace(r.Query), 200), r.Offset)
	case "message":
		b, err := account()
		if err != nil {
			return nil, err
		}
		return b.Message(ctx, r.Folder, r.UID, r.Images)
	case "flag":
		flag := map[string]imap.Flag{"seen": imap.FlagSeen, "flagged": imap.FlagFlagged}[r.Flag]
		b, err := mails()
		if err != nil || flag == "" {
			return nil, cmpErr(err, errors.New("请求无效"))
		}
		return ok, b.Flag(ctx, r.Folder, r.UIDs, flag, r.On)
	case "move":
		b, err := mails()
		if err != nil || r.Target == "" {
			return nil, cmpErr(err, errors.New("请选择文件夹"))
		}
		return ok, b.Move(ctx, r.Folder, r.UIDs, r.Target)
	case "delete":
		b, err := mails()
		if err != nil {
			return nil, err
		}
		if r.Forever {
			return ok, b.Delete(ctx, r.Folder, r.UIDs)
		}
		trash, err := b.role(ctx, "trash", "已删除")
		if err != nil {
			return nil, err
		}
		if trash == r.Folder {
			return nil, errors.New("邮件已在「已删除」里")
		}
		return ok, b.Move(ctx, r.Folder, r.UIDs, trash)
	case "send":
		note, err := s.Send(ctx, l)
		return map[string]string{"note": note}, err
	case "draft":
		at, err := s.SaveDraft(ctx, l)
		return map[string]any{"draft": at}, err
	case "upload":
		data, err := base64.StdEncoding.DecodeString(r.Data)
		if err != nil {
			return nil, errors.New("请求无效")
		}
		id, err := s.uploads.add(r.ID, in.Name, data)
		return map[string]string{"id": id}, err
	case "upload/drop":
		s.uploads.drop(r.IDs...)
		return ok, nil
	case "save":
		b, err := account()
		if err != nil {
			return nil, err
		}
		name, _, data, err := b.File(ctx, r.Folder, r.UID, r.Part)
		if err != nil {
			return nil, err
		}
		path, err := saveFile(s.store.Dir(), name, data)
		if err != nil {
			return nil, err
		}
		s.mu.Lock()
		s.kept[path] = true
		s.mu.Unlock()
		return map[string]string{"path": path, "name": filepath.Base(path)}, nil
	case "reveal":
		s.mu.Lock()
		known := s.kept[r.Path]
		s.mu.Unlock()
		if !known {
			return nil, errors.New("找不到这个文件")
		}
		return ok, reveal(r.Path)
	case "open":
		address, err := webAddress(r.URL)
		if err != nil {
			return nil, err
		}
		return ok, s.open(address)
	case "settings":
		return ok, s.store.SetDir(r.Dir)
	}
	return nil, errors.New("not found")
}

func cmpErr(a, b error) error {
	if a != nil {
		return a
	}
	return b
}

func (s *Service) cancelSignIn() {
	s.mu.Lock()
	f := s.flow
	s.flow = nil
	s.mu.Unlock()
	if f != nil {
		f.finish(errors.New("登录已取消"))
	}
}

// run starts an operation as a job.
func (s *Service) run(name string, body []byte) (string, *job) {
	id, j := newID(), &job{done: make(chan struct{})}
	s.mu.Lock()
	s.jobs[id] = j
	s.mu.Unlock()
	go func() {
		defer close(j.done)
		defer time.AfterFunc(jobKept, func() { s.end(id) })
		defer func() {
			if x := recover(); x != nil { // a mail nobody thought of must not end the program
				log.Printf("%s: %v", name, x)
				j.v, j.err = nil, errors.New("处理这封邮件时出错")
			}
		}()
		ctx, cancel := context.WithTimeout(context.Background(), jobLimit)
		defer cancel()
		j.v, j.err = s.operation(ctx, name, body)
	}()
	return id, j
}

func (s *Service) end(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.jobs, id)
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hear(r)
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		answer(w, 403, map[string]string{"error": "forbidden"})
		return
	}
	name, local := strings.CutPrefix(r.URL.Path, "/local/")
	if local && r.Method == "GET" && name == "state" {
		answer(w, 200, s.state())
		return
	}
	if !local || r.Method != "POST" {
		answer(w, 404, map[string]string{"error": "not found"})
		return
	}
	var body json.RawMessage
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&body) != nil {
		answer(w, 400, map[string]string{"error": "请求无效"})
		return
	}
	var id string
	var j *job
	if name == "wait" {
		var x struct{ Job string }
		json.Unmarshal(body, &x)
		s.mu.Lock()
		id, j = x.Job, s.jobs[x.Job]
		s.mu.Unlock()
		if j == nil {
			answer(w, 400, map[string]string{"error": "操作的结果已过期，请刷新查看"})
			return
		}
	} else {
		id, j = s.run(name, body)
	}
	select {
	case <-j.done:
	case <-time.After(answerIn):
		answer(w, 202, map[string]string{"job": id})
		return
	}
	s.end(id)
	if j.err != nil {
		answer(w, 400, map[string]string{"error": explain(j.err).Error()})
		return
	}
	answer(w, 200, j.v)
}

func answer(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	e := json.NewEncoder(w)
	e.SetEscapeHTML(false) // mail is full of < and >, and answers are limited
	e.Encode(v)
}
