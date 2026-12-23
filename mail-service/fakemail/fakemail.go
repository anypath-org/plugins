// Package fakemail is a mail service for tests: IMAP and SMTP over TLS and
// Microsoft's sign-in, all in memory.
package fakemail

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

const Password = "right"

// Folders of a new user, with the special use the server tells.
var Folders = []struct {
	Name string
	Attr imap.MailboxAttr
}{{"INBOX", ""}, {"Sent Messages", ""}, {"Drafts", imap.MailboxAttrDrafts}, {"Deleted Messages", imap.MailboxAttrTrash}, {"Junk", imap.MailboxAttrJunk}, {"其他文件夹", ""}}

// Sent is a mail the SMTP server took.
type Sent struct {
	From string
	To   []string
	Raw  string
}

type Server struct {
	User      string
	PEM       []byte
	IMAP      int // ports on localhost
	SMTP      int // TLS
	Submit    int // STARTTLS
	Microsoft string

	mu          sync.Mutex
	user        *imapmemserver.User
	sent        []Sent
	conns       map[net.Conn]bool
	Logins      int
	Fetches     int
	SavesSent   bool   // the server files sent mail itself
	DropAfter   bool   // ends the connection once it has a whole mail
	NoStructure bool   // ends the connection when asked for BODYSTRUCTURE
	refresh     string // the valid refresh token
	access      string
	challenge   string
	Refreshes   int
	Revoked     bool
	Expires     int
}

func (s *Server) With(f func()) { s.mu.Lock(); defer s.mu.Unlock(); f() }

func (s *Server) Sent() []Sent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.sent)
}

// Add puts a mail into a folder.
func (s *Server) Add(folder, raw string, flags ...imap.Flag) uint32 {
	if !strings.Contains(raw, "\r\n") {
		raw = strings.ReplaceAll(raw, "\n", "\r\n")
	}
	d, err := s.user.Append(folder, bytes.NewReader([]byte(raw)), &imap.AppendOptions{Flags: flags, Time: time.Now()})
	if err != nil {
		panic(err)
	}
	return uint32(d.UID)
}

func (s *Server) Count(folder string) int {
	d, err := s.user.Status(folder, &imap.StatusOptions{NumMessages: true})
	if err != nil {
		panic(err)
	}
	return int(*d.NumMessages)
}

// Cut ends every IMAP connection.
func (s *Server) Cut() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.conns {
		c.Close()
		delete(s.conns, c)
	}
}

func (s *Server) login(user, password string) bool {
	return strings.EqualFold(user, s.User) && password == Password
}

func (s *Server) bearer(user, token string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.EqualFold(user, s.User) && token != "" && token == s.access
}

type session struct {
	*imapmemserver.UserSession
	s    *Server
	conn *imapserver.Conn
	in   bool
}

func (x *session) enter() error {
	x.in = true
	x.s.mu.Lock()
	x.s.Logins++
	x.s.mu.Unlock()
	return nil
}

func (x *session) Login(user, password string) error {
	if !x.s.login(user, password) {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Text: "Login fail. 请使用授权码"}
	}
	return x.enter()
}
func (x *session) Close() error {
	if x.in {
		return x.UserSession.Close()
	}
	return nil
}
func (x *session) AuthenticateMechanisms() []string { return []string{"PLAIN", "XOAUTH2"} }
func (x *session) Authenticate(mech string) (sasl.Server, error) {
	if mech == "XOAUTH2" {
		return &xoauth2{ok: x.s.bearer, done: x.enter, no: imapserver.ErrAuthFailed}, nil
	}
	return sasl.NewPlainServer(func(_, user, password string) error { return x.Login(user, password) }), nil
}
func (x *session) List(w *imapserver.ListWriter, ref string, patterns []string, o *imap.ListOptions) error {
	for _, f := range Folders {
		d := &imap.ListData{Mailbox: f.Name, Delim: '/'}
		if f.Attr != "" {
			d.Attrs = []imap.MailboxAttr{f.Attr}
		}
		if err := w.WriteList(d); err != nil {
			return err
		}
	}
	return nil
}
func (x *session) Fetch(w *imapserver.FetchWriter, set imap.NumSet, o *imap.FetchOptions) error {
	x.s.mu.Lock()
	x.s.Fetches++
	cut := x.s.NoStructure && o.BodyStructure != nil
	x.s.mu.Unlock()
	if cut {
		x.conn.NetConn().Close()
		return errors.New("cut")
	}
	return x.UserSession.Fetch(w, set, o)
}

type xoauth2 struct {
	ok   func(user, token string) bool
	done func() error
	no   error
	bad  bool
}

func (x *xoauth2) Next(r []byte) ([]byte, bool, error) {
	if x.bad {
		return nil, true, x.no
	}
	if r == nil {
		return []byte{}, false, nil
	}
	user, token := "", ""
	for _, f := range strings.Split(string(r), "\x01") {
		if v, ok := strings.CutPrefix(f, "user="); ok {
			user = v
		}
		if v, ok := strings.CutPrefix(f, "auth=Bearer "); ok {
			token = v
		}
	}
	if !x.ok(user, token) {
		x.bad = true
		return []byte(`{"status":"400"}`), false, nil
	}
	return nil, true, x.done()
}

type mailSession struct {
	s    *Server
	c    *smtp.Conn
	in   bool
	mail Sent
}

func (x *mailSession) AuthMechanisms() []string { return []string{"PLAIN", "XOAUTH2"} }
func (x *mailSession) Auth(mech string) (sasl.Server, error) {
	enter := func() error { x.in = true; return nil }
	if mech == "XOAUTH2" {
		return &xoauth2{ok: x.s.bearer, done: enter, no: smtp.ErrAuthFailed}, nil
	}
	return sasl.NewPlainServer(func(_, user, password string) error {
		if !x.s.login(user, password) {
			return smtp.ErrAuthFailed
		}
		return enter()
	}), nil
}
func (x *mailSession) Reset()        { x.mail = Sent{} }
func (x *mailSession) Logout() error { return nil }
func (x *mailSession) Mail(from string, _ *smtp.MailOptions) error {
	if !x.in {
		return smtp.ErrAuthRequired
	}
	x.mail.From = from
	return nil
}
func (x *mailSession) Rcpt(to string, _ *smtp.RcptOptions) error {
	if strings.HasPrefix(to, "nobody@") {
		return &smtp.SMTPError{Code: 550, Message: "no such user"}
	}
	x.mail.To = append(x.mail.To, to)
	return nil
}
func (x *mailSession) Data(r io.Reader) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	x.mail.Raw = string(b)
	x.s.mu.Lock()
	x.s.sent = append(x.s.sent, x.mail)
	save, drop := x.s.SavesSent, x.s.DropAfter
	x.s.mu.Unlock()
	if save {
		x.s.Add("Sent Messages", string(b), imap.FlagSeen)
	}
	if drop {
		x.c.Conn().Close()
	}
	return nil
}

func port(l net.Listener) int { return l.Addr().(*net.TCPAddr).Port }

// Start runs the servers for one user. The IMAP server has every extension
// it knows, or just caps.
func Start(user string, caps ...imap.Cap) (*Server, error) {
	s := &Server{User: user, conns: map[net.Conn]bool{}, Expires: 3600}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	t := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "fakemail"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, t, t, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	s.PEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	conf := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	quiet := log.New(io.Discard, "", 0)

	s.user = imapmemserver.NewUser(user, Password)
	for _, f := range Folders {
		if err := s.user.Create(f.Name, nil); err != nil {
			return nil, err
		}
	}
	listen := func() (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }
	l, err := listen()
	if err != nil {
		return nil, err
	}
	s.IMAP = port(l)
	in := func(caps imap.CapSet) *imapserver.Server {
		return imapserver.New(&imapserver.Options{Logger: quiet, Caps: caps, NewSession: func(c *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			s.mu.Lock()
			s.conns[c.NetConn()] = true
			s.mu.Unlock()
			return &session{UserSession: imapmemserver.NewUserSession(s.user), s: s, conn: c}, nil, nil
		}})
	}
	set := imap.CapSet{imap.CapIMAP4rev1: {}}
	if len(caps) == 0 {
		caps = []imap.Cap{imap.CapIMAP4rev2}
	}
	for _, c := range caps {
		set[c] = struct{}{}
	}
	go in(set).Serve(tls.NewListener(l, conf))

	out := func() *smtp.Server {
		x := smtp.NewServer(smtp.BackendFunc(func(c *smtp.Conn) (smtp.Session, error) { return &mailSession{s: s, c: c}, nil }))
		x.Domain, x.ErrorLog, x.TLSConfig = "localhost", quiet, conf
		x.MaxMessageBytes = 40 << 20
		return x
	}
	if l, err = listen(); err != nil {
		return nil, err
	}
	s.SMTP = port(l)
	go out().Serve(tls.NewListener(l, conf))
	if l, err = listen(); err != nil {
		return nil, err
	}
	s.Submit = port(l)
	go out().Serve(l)

	if l, err = listen(); err != nil {
		return nil, err
	}
	s.Microsoft = fmt.Sprintf("https://localhost:%d", port(l))
	go (&http.Server{Handler: http.HandlerFunc(s.microsoft), ErrorLog: quiet}).Serve(tls.NewListener(l, conf))
	return s, nil
}

func token() string {
	b := make([]byte, 12)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// microsoft agrees at once to /authorize, or refuses with ?refuse=1.
func (s *Server) microsoft(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.URL.Path == "/authorize" {
		q := r.URL.Query()
		back := url.Values{"state": {q.Get("state")}, "code": {"the-code"}}
		if q.Get("code_challenge_method") != "S256" || q.Get("client_id") == "" || q.Get("login_hint") == "" {
			http.Error(w, "bad request", 400)
			return
		}
		if q.Get("refuse") != "" {
			back = url.Values{"state": {q.Get("state")}, "error": {"access_denied"}}
		}
		s.challenge = q.Get("code_challenge")
		http.Redirect(w, r, q.Get("redirect_uri")+"/?"+back.Encode(), 302)
		return
	}
	r.ParseForm()
	f := r.PostForm
	sum := sha256.Sum256([]byte(f.Get("code_verifier")))
	good := false
	switch f.Get("grant_type") {
	case "authorization_code":
		good = f.Get("code") == "the-code" && base64.RawURLEncoding.EncodeToString(sum[:]) == s.challenge
	case "refresh_token":
		good = f.Get("refresh_token") == s.refresh && !s.Revoked
		s.Refreshes++
	}
	w.Header().Set("Content-Type", "application/json")
	if !good {
		w.WriteHeader(400)
		json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant", "error_description": "AADSTS70000"})
		return
	}
	s.refresh, s.access = token(), token()
	json.NewEncoder(w).Encode(map[string]any{"access_token": s.access, "refresh_token": s.refresh, "expires_in": s.Expires})
}
