package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/http/httpproxy"
)

// Service answers the plugin's view on this computer. The device program
// adds the token; other devices reach nothing here.
type Service struct {
	token  string
	store  *Store
	broken error // the account list could not be read
	proxy  *httpproxy.Config
	notify func(id string, title, body bilingual)
	now    func() time.Time

	mu     sync.Mutex
	clouds map[string]*cloud
}

// takeProxy reads the proxy the host passed in the environment and clears
// it, so that an account may connect without it.
func takeProxy() *httpproxy.Config {
	c := httpproxy.FromEnvironment()
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"} {
		os.Unsetenv(k)
		os.Unsetenv(strings.ToLower(k))
	}
	return c
}

func NewService(data, token string, proxy *httpproxy.Config, notify func(id string, title, body bilingual)) *Service {
	store, err := NewStore(data)
	return &Service{token: token, store: store, broken: err, proxy: proxy, notify: notify, now: time.Now, clouds: map[string]*cloud{}}
}

func (s *Service) proxied() bool { return s.proxy != nil && s.proxy.HTTPSProxy != "" }

// transport is replaced in tests.
var transport = func() *http.Transport {
	return &http.Transport{TLSHandshakeTimeout: 15 * time.Second, MaxIdleConnsPerHost: 4, IdleConnTimeout: time.Minute, ForceAttemptHTTP2: true}
}

func (s *Service) client(direct bool) *http.Client {
	tr := transport()
	if s.proxied() && !direct {
		f := s.proxy.ProxyFunc()
		tr.Proxy = func(r *http.Request) (*url.URL, error) { return f(r.URL) }
	}
	return &http.Client{Transport: tr, Timeout: 90 * time.Second,
		// Keys and tokens go to no address but the one they were meant for.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// Start reads the saved accounts.
func (s *Service) Start() { s.follow(nil) }

// follow starts and stops readers to match the saved accounts; those in
// changed begin anew.
func (s *Service) follow(changed []string) {
	list := s.store.List()
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, c := range s.clouds {
		gone := !slices.ContainsFunc(list, func(a Account) bool { return a.ID == id })
		if gone || slices.Contains(changed, id) {
			c.stop()
			delete(s.clouds, id)
			os.Remove(c.file)
		}
	}
	for _, a := range list {
		if s.clouds[a.ID] == nil {
			s.clouds[a.ID] = s.start(a.ID)
		}
	}
}

func (s *Service) state() any {
	type view struct {
		Account
		Direct bool   `json:"direct"`
		Result Result `json:"result"`
	}
	list := []view{}
	v := s.store.Snapshot()
	for _, a := range s.store.List() {
		s.mu.Lock()
		c := s.clouds[a.ID]
		s.mu.Unlock()
		x := view{Account: a, Direct: v.Direct[a.ID]}
		if c != nil {
			x.Result = c.view()
		}
		x.Result.fill()
		x.Result.Told = nil
		list = append(list, x)
	}
	notes := map[string]string{}
	for k, n := range v.Notes {
		if n.Text != "" {
			notes[k] = n.Text
		}
	}
	out := map[string]any{"accounts": list, "notes": notes, "settings": v.Settings, "auto": v.Auto, "sync": map[string]bool{"on": v.Sync.On, "dirty": v.Sync.Dirty}, "proxied": s.proxied()}
	if s.broken != nil {
		out["error"] = s.broken.Error()
	}
	return out
}

type request struct {
	ID       string
	Kind     string
	Name     string
	Site     string
	Key      string
	Secret   string
	Projects string
	Table    string
	Low      string
	Direct   bool
	Server   string
	Text     string
	Span     string
	Group    string
	Days     int
	Spike    bool
	Auto     bool
	Value    string
	Revision int
	Force    bool
	Seq      int
}

var keyPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

// account checks the form. old is nil for a new account.
func (r request) account(old *Account) (a Account, secret string, err error) {
	bad := func(t string) (Account, string, error) { return a, "", errors.New(t) }
	if old != nil {
		r.Kind = old.Kind
	}
	a = Account{Kind: r.Kind, Name: strings.TrimSpace(r.Name)}
	secret = strings.TrimSpace(r.Secret)
	if len([]rune(a.Name)) > 40 {
		return bad("名称最多 40 个字")
	}
	switch r.Kind {
	case "aliyun":
		a.Key, a.Site = strings.TrimSpace(r.Key), r.Site
		if a.Site != "cn" && a.Site != "intl" {
			return bad("请选择国内站或国际站")
		}
		if !keyPattern.MatchString(a.Key) {
			return bad("请填写 AccessKey ID")
		}
		if t := strings.TrimSpace(r.Low); t != "" {
			m, ok := parseMoney(t)
			if !ok || m < 0 {
				return bad("余额提醒请填写数字")
			}
			a.Low = m
		}
		if secret == "" && (old == nil || old.Key != a.Key) {
			return bad("请填写 AccessKey Secret")
		}
		if a.Name == "" {
			a.Name = "阿里云"
		}
	case "google":
		if secret == "" && old == nil {
			return bad("请选择服务账号的 JSON 密钥文件")
		}
		project := ""
		if old != nil {
			a.Key = old.Key
		}
		if secret != "" {
			k, err := parseGoogleKey(secret)
			if err != nil {
				return a, "", err
			}
			// Only what is needed, without the addresses in the file.
			b, _ := json.Marshal(k)
			a.Key, project, secret = k.Email, k.Project, string(b)
		}
		for _, p := range strings.FieldsFunc(r.Projects, func(c rune) bool { return strings.ContainsRune(" ,，、\n\t", c) }) {
			if !projectPattern.MatchString(p) {
				return bad("项目 ID 无效：" + clip(p, 60))
			}
			a.Projects = some(append(a.Projects, p)...)
		}
		if len(a.Projects) == 0 && project != "" {
			a.Projects = []string{project}
		}
		if len(a.Projects) == 0 || len(a.Projects) > 20 {
			return bad("请填写 1 到 20 个项目 ID")
		}
		a.Table = strings.Trim(strings.TrimSpace(r.Table), "`")
		if a.Table != "" && !tablePattern.MatchString(a.Table) {
			return bad("账单数据表的写法应为 项目.数据集.gcp_billing_export_v1_…")
		}
		if a.Name == "" {
			a.Name = "谷歌云"
		}
	default:
		return bad("请选择云厂商")
	}
	if old != nil {
		a.ID = old.ID
	} else {
		// The same on every computer, so that syncing finds them equal.
		a.ID = hash(a.Kind + "\n" + a.Key)[:16]
	}
	return a, secret, nil
}

func (s *Service) save(ctx context.Context, r request) (any, error) {
	var old *Account
	if r.ID != "" {
		a, err := s.store.Get(r.ID)
		if err != nil {
			return nil, err
		}
		old = &a
	}
	a, secret, err := r.account(old)
	if err != nil {
		return nil, err
	}
	if old == nil {
		if _, err := s.store.Get(a.ID); err == nil {
			return nil, errors.New("已添加过这个账号")
		}
	}
	use := secret
	if use == "" {
		if use, err = s.store.Secret(a.ID); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	client := s.client(r.Direct)
	if a.Kind == "google" {
		k, e := parseGoogleKey(use)
		if err = e; err == nil {
			err = (&google{http: client, key: k}).check(ctx)
		}
	} else {
		err = (&aliyun{http: client, id: a.Key, secret: use, intl: a.Site == "intl"}).check(ctx)
	}
	if err != nil {
		return nil, errors.New(explain("key", err))
	}
	if err := s.store.Put(a, secret, r.Direct); err != nil {
		return nil, err
	}
	// A new name or threshold needs nothing read again.
	if old == nil || secret != "" || a.Key != old.Key || a.Site != old.Site || a.Table != old.Table || !slices.Equal(a.Projects, old.Projects) {
		s.follow([]string{a.ID})
	} else {
		s.follow(nil)
	}
	return map[string]string{"id": a.ID}, nil
}

var ok = map[string]bool{"ok": true}

func (s *Service) operation(ctx context.Context, name string, body []byte) (any, error) {
	var r request
	if json.Unmarshal(body, &r) != nil {
		return nil, errors.New("请求无效")
	}
	if s.broken != nil {
		return nil, s.broken
	}
	switch name {
	case "account/save":
		return s.save(ctx, r)
	case "account/remove":
		if err := s.store.Remove(r.ID); err != nil {
			return nil, err
		}
		s.follow(nil)
		return ok, nil
	case "refresh":
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, c := range s.clouds {
			c.refresh()
		}
		return ok, nil
	case "load":
		return s.load(ctx, r.ID, r.Server, r.Span, r.Group)
	case "note":
		if _, err := s.store.Get(r.ID); err != nil {
			return nil, err
		}
		text := strings.TrimSpace(r.Text)
		if len([]rune(text)) > 100 || r.Server == "" || len(r.Server) > 100 {
			return nil, errors.New("备注最多 100 个字")
		}
		return ok, s.store.edit(func(v *saved) error {
			k := r.ID + "/" + r.Server
			v.Notes[k] = Note{text, v.next(v.Notes[k].stamp)}
			return nil
		})
	case "settings":
		if r.Days < 0 || r.Days > 90 {
			return nil, errors.New("提前的天数应在 0 到 90 之间")
		}
		return ok, s.store.edit(func(v *saved) error {
			v.Settings = Settings{r.Days, r.Spike, v.next(v.Settings.stamp)}
			return nil
		})
	case "auto": // of this computer, so nothing to sync
		return ok, s.store.change(func(v *saved) error {
			v.Auto = r.Auto
			return nil
		})
	case "sync/start":
		key, err := s.store.SyncStart()
		return map[string]string{"key": key}, err
	case "sync/join":
		return ok, s.store.SyncJoin(r.Text, r.Value)
	case "sync/key":
		key, err := s.store.syncKey()
		if err != nil {
			return nil, err
		}
		return map[string]string{"key": formatKey(key)}, nil
	case "sync/stop":
		return ok, s.store.SyncStop()
	case "sync/pull":
		before := s.store.Snapshot()
		reply, err := s.store.SyncPull(r.Value, r.Revision, r.Force)
		if err == nil && reply.Changed {
			var changed []string
			for id, a := range s.store.Snapshot().Accounts {
				if old := before.Accounts[id]; old.stamp != a.stamp && !(old.Key == a.Key && old.Site == a.Site && old.Table == a.Table && slices.Equal(old.Projects, a.Projects)) {
					changed = append(changed, id)
				}
			}
			s.follow(changed)
			s.mu.Lock()
			for id, a := range s.store.Snapshot().Accounts {
				if c := s.clouds[id]; c != nil && before.Accounts[id].stamp != a.stamp {
					c.refresh() // the secret may be another
				}
			}
			s.mu.Unlock()
		}
		return reply, err
	case "sync/written":
		return ok, s.store.SyncWritten(r.Seq)
	}
	return nil, errUnknown
}

var errUnknown = errors.New("没有这个操作")

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hear(r)
	name, local := strings.CutPrefix(r.URL.Path, "/local/")
	if !local || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-AnyPath-Token")), []byte(s.token)) != 1 {
		http.Error(w, "forbidden", 403)
		return
	}
	reply := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	if name == "state" && r.Method == "GET" {
		reply(200, s.state())
		return
	}
	if r.Method != "POST" {
		reply(405, map[string]string{"error": "请求无效"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	var v any
	if err == nil {
		v, err = s.operation(r.Context(), name, body)
	}
	if err != nil {
		reply(400, map[string]string{"error": err.Error()})
		return
	}
	reply(200, v)
}
