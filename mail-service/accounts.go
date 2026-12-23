package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/mail"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

// Server is where to connect. Both ways are encrypted: TLS from the start,
// or STARTTLS, without which no password is sent.
type Server struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	StartTLS bool   `json:"starttls,omitempty"`
}

var hostPattern = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$`)

func (s Server) valid() bool { return hostPattern.MatchString(s.Host) && s.Port > 0 && s.Port < 65536 }

// provider presets the servers of a mail service.
type provider struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Domains []string `json:"domains,omitempty"`
	IMAP    Server   `json:"imap"`
	SMTP    Server   `json:"smtp"`
	// Secret and Help tell what to enter as the password.
	Secret string `json:"secret,omitempty"`
	Help   string `json:"help,omitempty"`
	Link   string `json:"link,omitempty"`
}

const microsoft = "outlook"

var providers = []provider{
	{ID: "qq", Name: "QQ 邮箱", Domains: []string{"qq.com", "foxmail.com", "vip.qq.com"}, IMAP: Server{"imap.qq.com", 993, false}, SMTP: Server{"smtp.qq.com", 465, false},
		Secret: "授权码", Help: "在 QQ 邮箱网页版的「设置 → 账号」里开启 IMAP/SMTP 服务，生成授权码。不要填 QQ 密码。", Link: "https://mail.qq.com/"},
	{ID: "163", Name: "163 邮箱", Domains: []string{"163.com"}, IMAP: Server{"imap.163.com", 993, false}, SMTP: Server{"smtp.163.com", 465, false},
		Secret: "授权码", Help: "在网易邮箱网页版的「设置 → POP3/SMTP/IMAP」里开启 IMAP/SMTP 服务，新增授权密码。", Link: "https://mail.163.com/"},
	{ID: "126", Name: "126 邮箱", Domains: []string{"126.com"}, IMAP: Server{"imap.126.com", 993, false}, SMTP: Server{"smtp.126.com", 465, false},
		Secret: "授权码", Help: "在网易邮箱网页版的「设置 → POP3/SMTP/IMAP」里开启 IMAP/SMTP 服务，新增授权密码。", Link: "https://mail.126.com/"},
	{ID: "gmail", Name: "Gmail", Domains: []string{"gmail.com", "googlemail.com"}, IMAP: Server{"imap.gmail.com", 993, false}, SMTP: Server{"smtp.gmail.com", 465, false},
		Secret: "应用专用密码", Help: "先在 Google 账号开启两步验证，再创建应用专用密码。", Link: "https://myaccount.google.com/apppasswords"},
	{ID: "icloud", Name: "iCloud 邮箱", Domains: []string{"icloud.com", "me.com", "mac.com"}, IMAP: Server{"imap.mail.me.com", 993, false}, SMTP: Server{"smtp.mail.me.com", 587, true},
		Secret: "App 专用密码", Help: "在 Apple 账户的「登录与安全」里生成 App 专用密码。", Link: "https://account.apple.com/"},
	{ID: microsoft, Name: "Outlook", Domains: []string{"outlook.com", "hotmail.com", "live.com", "msn.com"}, IMAP: Server{"outlook.office365.com", 993, false}, SMTP: Server{"smtp-mail.outlook.com", 587, true}},
	{ID: "other", Name: "其他邮箱", Secret: "密码", Help: "服务器地址和端口请查看邮箱服务商的说明。"},
}

func findProvider(id string) *provider {
	for i := range providers {
		if providers[i].ID == id {
			return &providers[i]
		}
	}
	return nil
}

// secret is what is sealed of an account.
type secret struct {
	Password string `json:"password,omitempty"`
	Refresh  string `json:"refresh,omitempty"` // Microsoft refresh token
}

// Account as saved.
type Account struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Email    string `json:"email"`
	Name     string `json:"name"` // shown to recipients
	User     string `json:"user"`
	IMAP     Server `json:"imap"`
	SMTP     Server `json:"smtp"`
	Direct   bool   `json:"direct,omitempty"` // no proxy
	Quiet    bool   `json:"quiet,omitempty"`  // no notifications
	Sealed   string `json:"sealed"`
}

type saved struct {
	Accounts []Account `json:"accounts"`
	Dir      string    `json:"dir,omitempty"` // where attachments are saved
}

// Store keeps the accounts in <data>/accounts.json.
type Store struct {
	data, file string
	mu         sync.Mutex
	vault      *vault
	saved      saved
}

var errNoAccount = errors.New("没有这个账号")

func NewStore(data string) (*Store, error) {
	s := &Store{data: data, file: filepath.Join(data, "accounts.json")}
	b, err := os.ReadFile(s.file)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return s, err
	}
	if json.Unmarshal(b, &s.saved) != nil {
		return s, errors.New("邮箱账号列表已损坏：" + s.file)
	}
	return s, nil
}

func newID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// writeFile replaces a file as a whole.
func writeFile(file string, v any) error {
	b, _ := json.MarshalIndent(v, "", " ")
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", b, 0600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// write saves v. The caller holds mu.
func (s *Store) write(v saved) error {
	if err := writeFile(s.file, v); err != nil {
		return errors.New("无法保存设置：" + err.Error())
	}
	s.saved = v
	return nil
}

// unlocked returns the vault. The caller holds mu.
func (s *Store) unlocked() (*vault, error) {
	if s.vault == nil {
		v, err := openVault(s.data, len(s.saved.Accounts) == 0)
		if err != nil {
			return nil, err
		}
		s.vault = v
	}
	return s.vault, nil
}

func (s *Store) List() []Account {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.saved.Accounts)
}

func (s *Store) Get(id string) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.index(id); i >= 0 {
		return s.saved.Accounts[i], nil
	}
	return Account{}, errNoAccount
}

func (s *Store) index(id string) int {
	return slices.IndexFunc(s.saved.Accounts, func(a Account) bool { return a.ID == id })
}

func (s *Store) Secret(id string) (secret, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.index(id)
	if i < 0 {
		return secret{}, errNoAccount
	}
	v, err := s.unlocked()
	if err != nil {
		return secret{}, err
	}
	return v.open(id, s.saved.Accounts[i].Sealed)
}

// Put saves a, in place of the account with its ID if there is one. Without
// a new secret the saved one stays.
func (s *Store) Put(a Account, x *secret) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.saved
	next.Accounts = slices.Clone(next.Accounts)
	i := s.index(a.ID)
	for j, o := range next.Accounts {
		if j != i && strings.EqualFold(o.Email, a.Email) {
			return errors.New("已添加过这个邮箱")
		}
	}
	if x != nil {
		v, err := s.unlocked()
		if err != nil {
			return err
		}
		a.Sealed = v.seal(a.ID, *x)
	} else if i >= 0 {
		a.Sealed = next.Accounts[i].Sealed
	}
	if i >= 0 {
		next.Accounts[i] = a
	} else {
		next.Accounts = append(next.Accounts, a)
	}
	return s.write(next)
}

// Renew replaces only the secret of an account.
func (s *Store) Renew(id string, x secret) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.index(id)
	if i < 0 {
		return errNoAccount
	}
	v, err := s.unlocked()
	if err != nil {
		return err
	}
	next := s.saved
	next.Accounts = slices.Clone(next.Accounts)
	next.Accounts[i].Sealed = v.seal(id, x)
	return s.write(next)
}

func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.index(id)
	if i < 0 {
		return errNoAccount
	}
	next := s.saved
	next.Accounts = slices.Delete(slices.Clone(next.Accounts), i, i+1)
	if len(next.Accounts) == 0 {
		s.vault = nil // a lost key no longer matters
	}
	return s.write(next)
}

// Dir is where attachments are saved: the chosen folder or the downloads
// folder of the user.
func (s *Store) Dir() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.saved.Dir != "" {
		return s.saved.Dir
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Downloads")
}

func (s *Store) SetDir(dir string) error {
	if dir != "" {
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() || !filepath.IsAbs(dir) {
			return errors.New("目录不存在：" + dir)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.saved
	next.Dir = dir
	return s.write(next)
}

// input is an account as entered in the view.
type input struct {
	Provider, Email, Name, User, Password string
	IMAP, SMTP                            Server
	Direct, Quiet                         bool
}

// account checks what was entered and fills in the preset servers.
func (in input) account(id string) (Account, error) {
	p := findProvider(in.Provider)
	if p == nil {
		return Account{}, errors.New("请选择邮箱类型")
	}
	email := strings.TrimSpace(in.Email)
	if a, err := mail.ParseAddress(email); err != nil || a.Address != email || strings.ContainsAny(email, "\r\n") {
		return Account{}, errors.New("邮箱地址无效")
	}
	name := strings.TrimSpace(in.Name)
	if len([]rune(name)) > 64 || strings.ContainsAny(name, "\r\n") {
		return Account{}, errors.New("显示名称最多 64 个字符")
	}
	a := Account{ID: id, Provider: p.ID, Email: email, Name: name, User: email, IMAP: p.IMAP, SMTP: p.SMTP, Direct: in.Direct, Quiet: in.Quiet}
	switch p.ID {
	case "other":
		a.IMAP, a.SMTP = in.IMAP, in.SMTP
		if !a.IMAP.valid() || !a.SMTP.valid() {
			return Account{}, errors.New("请填写收信和发信服务器的地址和端口")
		}
		if u := strings.TrimSpace(in.User); u != "" {
			a.User = u
		}
	case microsoft:
		// Accounts of an organisation send through another server.
		_, domain, _ := strings.Cut(strings.ToLower(email), "@")
		if !slices.ContainsFunc(p.Domains, func(d string) bool { return d == domain }) &&
			!strings.HasPrefix(domain, "outlook.") && !strings.HasPrefix(domain, "hotmail.") && !strings.HasPrefix(domain, "live.") {
			a.SMTP.Host = "smtp.office365.com"
		}
	}
	return a, nil
}
