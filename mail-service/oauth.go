package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// microsoft.txt holds the ID of the application registered with Microsoft
// (a public client: the ID is no secret). Empty, Outlook is not offered.
//
//go:embed microsoft.txt
var microsoftID string

var (
	microsoftBase = "https://login.microsoftonline.com/common/oauth2/v2.0"
	signInTime    = 5 * time.Minute
)

const microsoftScope = "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send"

func clientID() string { return strings.TrimSpace(microsoftID) }

var errRelogin = errors.New("微软登录已失效，请重新登录")

type tokens struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
	Expires int    `json:"expires_in"`
	Error   string `json:"error"`
	Text    string `json:"error_description"`
}

func (n network) tokens(ctx context.Context, direct bool, form url.Values) (tokens, error) {
	form.Set("client_id", clientID())
	form.Set("scope", microsoftScope)
	req, err := http.NewRequestWithContext(ctx, "POST", microsoftBase+"/token", strings.NewReader(form.Encode()))
	if err != nil {
		return tokens{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := n.client(direct).Do(req)
	if err != nil {
		var u *url.Error // its text has the address only
		if errors.As(err, &u) {
			err = u.Err
		}
		return tokens{}, errors.New("连不上微软登录服务，请检查网络：" + err.Error())
	}
	defer resp.Body.Close()
	var t tokens
	if json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&t) != nil {
		return t, fmt.Errorf("微软登录服务回应异常（%d）", resp.StatusCode)
	}
	if t.Error == "invalid_grant" || t.Error == "interaction_required" {
		return t, errRelogin
	}
	if t.Error != "" || resp.StatusCode != 200 || t.Access == "" {
		line, _, _ := strings.Cut(t.Text, "\n")
		return t, fmt.Errorf("微软登录失败：%s", clip(strings.TrimSpace(t.Error+" "+line), 300))
	}
	return t, nil
}

// access caches the short-lived tokens of the accounts, in memory.
type access struct {
	mu   sync.Mutex
	list map[string]*grant
}

type grant struct {
	mu    sync.Mutex // held while renewing: a refresh token may be used once
	token string
	until time.Time
}

func (x *access) of(id string) *grant {
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.list == nil {
		x.list = map[string]*grant{}
	}
	if x.list[id] == nil {
		x.list[id] = &grant{}
	}
	return x.list[id]
}

func (x *access) put(id string, t tokens) {
	g := x.of(id)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.token, g.until = t.Access, time.Now().Add(time.Duration(t.Expires)*time.Second-2*time.Minute)
}

func (x *access) drop(id string) {
	x.mu.Lock()
	defer x.mu.Unlock()
	delete(x.list, id)
}

// credential returns what the servers of a want.
func (s *Service) credential(ctx context.Context, a Account) (credential, error) {
	if a.Provider != microsoft {
		x, err := s.store.Secret(a.ID)
		return credential{password: x.Password}, err
	}
	g := s.access.of(a.ID)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.token != "" && time.Now().Before(g.until) {
		return credential{token: g.token}, nil
	}
	x, err := s.store.Secret(a.ID)
	if err != nil {
		return credential{}, err
	}
	t, err := s.net.tokens(ctx, a.Direct, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {x.Refresh}})
	if err != nil {
		return credential{}, err
	}
	if t.Refresh != "" && t.Refresh != x.Refresh {
		if err := s.store.Renew(a.ID, secret{Refresh: t.Refresh}); err != nil {
			return credential{}, err
		}
	}
	g.token, g.until = t.Access, time.Now().Add(time.Duration(t.Expires)*time.Second-2*time.Minute)
	return credential{token: g.token}, nil
}

// failed puts the error of signing in to a mail server into words.
func (s *Service) failed(a Account, err error) error {
	var auth *authError
	if a.Provider == microsoft && errors.As(err, &auth) {
		s.access.drop(a.ID) // the next attempt asks for a new token
		return &authError{auth.text, "Outlook 拒绝登录，请确认在微软页面登录的是 " + a.Email + "，并且该邮箱允许 IMAP 访问"}
	}
	return err
}

// signIn is one visit to Microsoft's sign-in page.
type signIn struct {
	id     string
	cancel context.CancelFunc

	mu   sync.Mutex
	done bool
	err  error
}

func (f *signIn) finish(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.done {
		f.done, f.err = true, err
	}
	f.cancel()
}

func (f *signIn) result() (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.done, f.err
}

func random() string {
	b := make([]byte, 32)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// SignIn opens Microsoft's page in the browser; its answer comes to a port
// of this computer that listens only meanwhile (RFC 8252, with PKCE). a is
// saved once both mail servers accept it.
func (s *Service) SignIn(a Account) (*signIn, error) {
	if clientID() == "" {
		return nil, errors.New("暂时不能添加 Outlook：还没有登记微软应用")
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	listeners := []net.Listener{ln}
	// "localhost" may mean either.
	if six, err := net.Listen("tcp6", fmt.Sprintf("[::1]:%d", port)); err == nil {
		listeners = append(listeners, six)
	}
	ctx, cancel := context.WithTimeout(context.Background(), signInTime)
	f := &signIn{id: newID(), cancel: cancel}
	state, verifier := random(), random()
	redirect := fmt.Sprintf("http://localhost:%d", port)
	sum := sha256.Sum256([]byte(verifier))
	var once sync.Once
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.URL.Path != "/" || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
			http.NotFound(w, r)
			return
		}
		first := false
		once.Do(func() { first = true })
		if !first {
			page(w, r, "请回到 AnyPath 查看结果。")
			return
		}
		if q.Get("error") != "" || q.Get("code") == "" {
			page(w, r, "没有完成登录，可以关闭此页，回到 AnyPath 重试。")
			f.finish(errors.New("已取消微软登录"))
			return
		}
		err := s.accept(ctx, a, q.Get("code"), verifier, redirect)
		if err != nil {
			page(w, r, "登录没有成功："+explain(err).Error())
		} else {
			page(w, r, "登录成功，可以关闭此页，回到 AnyPath。")
		}
		f.finish(err)
	})}
	for _, l := range listeners {
		go server.Serve(l)
	}
	context.AfterFunc(ctx, func() {
		f.finish(errors.New("登录已取消或超过 5 分钟没有完成"))
		// Lets the last page go out.
		end, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		server.Shutdown(end)
		server.Close()
	})
	address := microsoftBase + "/authorize?" + url.Values{
		"client_id": {clientID()}, "response_type": {"code"}, "redirect_uri": {redirect}, "response_mode": {"query"},
		"scope": {microsoftScope}, "state": {state}, "login_hint": {a.Email}, "prompt": {"select_account"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "code_challenge_method": {"S256"},
	}.Encode()
	if err := s.open(address); err != nil {
		f.finish(err)
		return nil, fmt.Errorf("打不开浏览器：%w", err)
	}
	return f, nil
}

func page(w http.ResponseWriter, r *http.Request, text string) {
	title := "AnyPath 邮箱"
	if !strings.HasPrefix(r.Header.Get("Accept-Language"), "zh") {
		title, text = english(title, 0), english(text, 0)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>%s</title><p style="font:16px/1.6 system-ui;max-width:32em;margin:20vh auto;padding:0 16px">%s</p>`, title, html.EscapeString(text))
}

func (s *Service) accept(ctx context.Context, a Account, code, verifier, redirect string) error {
	t, err := s.net.tokens(ctx, a.Direct, url.Values{"grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier}, "redirect_uri": {redirect}})
	if err != nil {
		return err
	}
	if t.Refresh == "" {
		return errors.New("微软没有给出长期授权，请重试")
	}
	if err := s.verify(ctx, a, credential{token: t.Access}); err != nil {
		return err
	}
	if err := s.save(a, &secret{Refresh: t.Refresh}); err != nil {
		return err
	}
	s.access.put(a.ID, t)
	return nil
}
