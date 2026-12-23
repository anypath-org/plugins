package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"net/mail"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-smtp"
)

const (
	attachLimit = 25 << 20 // of one mail, before encoding
	uploadLimit = 4 * attachLimit
	uploadAge   = 24 * time.Hour
)

// file is an attachment to send.
type file struct {
	name string
	data []byte
}

// uploads holds files picked for mails being written, in memory only.
type uploads struct {
	mu   sync.Mutex
	list map[string]*upload
}

type upload struct {
	file
	at time.Time
}

func (u *uploads) add(id, name string, data []byte) (string, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.list == nil {
		u.list = map[string]*upload{}
	}
	total := 0
	for k, f := range u.list {
		if time.Since(f.at) > uploadAge {
			delete(u.list, k)
		} else {
			total += len(f.data)
		}
	}
	if total+len(data) > uploadLimit {
		return "", errors.New("暂存的附件太多，请先发送或放弃其他邮件")
	}
	f := u.list[id]
	if id == "" {
		id, f = newID(), &upload{file: file{name: safeName(name)}}
		u.list[id] = f
	} else if f == nil {
		return "", errors.New("附件已过期，请重新添加")
	}
	if len(f.data)+len(data) > attachLimit {
		delete(u.list, id)
		return "", errors.New("附件合计不能超过 25 MB")
	}
	f.data, f.at = append(f.data, data...), time.Now()
	return id, nil
}

func (u *uploads) get(id string) (file, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if f := u.list[id]; f != nil {
		return f.file, nil
	}
	return file{}, errors.New("附件已过期，请重新添加")
}

func (u *uploads) drop(ids ...string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	for _, id := range ids {
		delete(u.list, id)
	}
}

// ref names a message, or one of its attachments.
type ref struct {
	Folder string `json:"folder"`
	UID    uint32 `json:"uid"`
	Part   string `json:"part"`
}

// letter is a mail as written in the view.
type letter struct {
	Account    string   `json:"account"`
	To         string   `json:"to"`
	Cc         string   `json:"cc"`
	Bcc        string   `json:"bcc"`
	Subject    string   `json:"subject"`
	Text       string   `json:"text"`
	InReplyTo  string   `json:"inReplyTo"`
	References string   `json:"references"`
	Uploads    []string `json:"uploads"`
	Keep       []ref    `json:"keep"`   // attachments of the forwarded mail or the draft
	Draft      *ref     `json:"draft"`  // the saved draft this one replaces
	Answer     *ref     `json:"answer"` // the mail this one answers
}

var named = regexp.MustCompile(`^(.*?)<\s*([^<>\s]+)\s*>$`)

// recipients reads what was typed into an address field.
func recipients(s string) ([]Person, error) {
	out := []Person{}
	for _, x := range splitList(strings.NewReplacer("\r", ",", "\n", ",").Replace(s)) {
		x = strings.TrimSpace(x)
		if x == "" {
			continue
		}
		p := Person{Addr: x}
		if m := named.FindStringSubmatch(x); m != nil {
			p = Person{strings.Trim(strings.TrimSpace(m[1]), `"`), m[2]}
		}
		a, err := mail.ParseAddress(p.Addr)
		if err != nil || a.Address != p.Addr || !ascii(p.Addr) || strings.ContainsAny(p.Addr, "\" \t") {
			return nil, fmt.Errorf("收件人地址无效：%s", clip(x, 100))
		}
		if !slices.ContainsFunc(out, func(o Person) bool { return strings.EqualFold(o.Addr, p.Addr) }) {
			out = append(out, p)
		}
	}
	return out, nil
}

func ascii(s string) bool {
	return !strings.ContainsFunc(s, func(r rune) bool { return r < 0x20 || r > 0x7E })
}

func addresses(list []Person) string {
	var out []string
	for _, p := range list {
		out = append(out, fold((&mail.Address{Name: strings.Map(printable, p.Name), Address: p.Addr}).String()))
	}
	return strings.Join(out, ",\r\n ")
}

func printable(r rune) rune {
	if r < 0x20 || r == 0x7F {
		return ' '
	}
	return r
}

// fold puts encoded words on lines of their own.
func fold(s string) string { return strings.ReplaceAll(s, "?= =?", "?=\r\n =?") }

func words(s string) string {
	return fold(mime.BEncoding.Encode("utf-8", strings.Map(printable, strings.TrimSpace(s))))
}

var idPattern = regexp.MustCompile(`<[^<>\s]{1,400}>`)

// ids keeps valid Message-IDs only: they come from others' mail.
func ids(s string) []string {
	return slices.DeleteFunc(idPattern.FindAllString(s, -1), func(x string) bool { return !ascii(x) })
}

func boundary() string {
	b := make([]byte, 16)
	rand.Read(b)
	return "=_" + hex.EncodeToString(b)
}

func messageID(email string) string {
	b := make([]byte, 16)
	rand.Read(b)
	return "<" + hex.EncodeToString(b) + "@" + email[strings.LastIndex(email, "@")+1:] + ">"
}

// build writes the mail. bcc is for the copies in the user's own folders;
// what is sent never has it.
func build(a Account, l letter, to, cc, bcc []Person, id string, now time.Time, files []file) []byte {
	var b bytes.Buffer
	head := func(k, v string) {
		if v != "" {
			fmt.Fprintf(&b, "%s: %s\r\n", k, v)
		}
	}
	head("From", addresses([]Person{{a.Name, a.Email}}))
	head("To", addresses(to))
	head("Cc", addresses(cc))
	head("Bcc", addresses(bcc))
	if l.Subject != "" {
		head("Subject", words(l.Subject))
	}
	head("Date", now.Format("Mon, 02 Jan 2006 15:04:05 -0700"))
	head("Message-ID", id)
	reply := ids(l.InReplyTo)
	if len(reply) > 0 {
		reply = reply[:1]
		head("In-Reply-To", reply[0])
	}
	refs := ids(l.References)
	if len(reply) > 0 && !slices.Contains(refs, reply[0]) {
		refs = append(refs, reply[0])
	}
	if len(refs) > 20 { // the first and the latest, as RFC 5322 suggests
		refs = append(refs[:1:1], refs[len(refs)-19:]...)
	}
	head("References", strings.Join(refs, "\r\n "))
	head("MIME-Version", "1.0")
	text := func() {
		b.WriteString("Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n")
		w := quotedprintable.NewWriter(&b)
		w.Write([]byte(strings.ReplaceAll(strings.ReplaceAll(l.Text, "\r\n", "\n"), "\n", "\r\n")))
		w.Close()
		b.WriteString("\r\n")
	}
	if len(files) == 0 {
		text()
		return b.Bytes()
	}
	line := boundary()
	fmt.Fprintf(&b, "Content-Type: multipart/mixed; boundary=\"%s\"\r\n\r\n--%s\r\n", line, line)
	text()
	for _, f := range files {
		kind, _, _ := mime.ParseMediaType(mime.TypeByExtension(strings.ToLower(filepath.Ext(f.name))))
		if kind == "" || strings.HasPrefix(kind, "message/") || strings.HasPrefix(kind, "multipart/") {
			kind = "application/octet-stream"
		}
		// The name twice: as the standard has it, and as older programs read it.
		fmt.Fprintf(&b, "--%s\r\nContent-Type: %s;\r\n name=\"%s\"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: %s\r\n\r\n",
			line, kind, words(f.name), mime.FormatMediaType("attachment", map[string]string{"filename": f.name}))
		s := base64.StdEncoding.EncodeToString(f.data)
		for len(s) > 0 {
			n := min(76, len(s))
			b.WriteString(s[:n] + "\r\n")
			s = s[n:]
		}
	}
	fmt.Fprintf(&b, "--%s--\r\n", line)
	return b.Bytes()
}

// prepared is a letter read and checked.
type prepared struct {
	to, cc, bcc []Person
	files       []file
}

func (s *Service) prepare(ctx context.Context, b *box, l letter) (p prepared, err error) {
	if p.to, err = recipients(l.To); err != nil {
		return
	}
	if p.cc, err = recipients(l.Cc); err != nil {
		return
	}
	if p.bcc, err = recipients(l.Bcc); err != nil {
		return
	}
	if len([]rune(l.Subject)) > 500 {
		return p, errors.New("主题最多 500 个字符")
	}
	total := 0
	add := func(f file) error {
		p.files = append(p.files, f)
		if total += len(f.data); total > attachLimit {
			return errors.New("附件合计不能超过 25 MB")
		}
		return nil
	}
	for _, k := range l.Keep {
		name, _, data, err := b.File(ctx, k.Folder, k.UID, k.Part)
		if err != nil {
			return p, errors.New("取不到原邮件的附件：" + explain(err).Error())
		}
		if err := add(file{safeName(name), data}); err != nil {
			return p, err
		}
	}
	for _, id := range l.Uploads {
		f, err := s.uploads.get(id)
		if err == nil {
			err = add(f)
		}
		if err != nil {
			return p, err
		}
	}
	return p, nil
}

// errUnsure: the server had the whole mail, but its answer never came.
var errUnsure = errors.New("发送时连接中断，邮件可能已经发出。请先查看「已发送」或向对方确认，再决定是否重发")

func submit(ctx context.Context, c *smtp.Client, from string, to []string, raw []byte) error {
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	defer c.Close()
	if size, ok := c.MaxMessageSize(); ok && size > 0 && len(raw) > size {
		return fmt.Errorf("邮件太大：这个邮箱最多发送 %d MB（附件编码后会变大约三分之一）", size>>20)
	}
	if err := c.Mail(from, nil); err != nil {
		return explain(err)
	}
	for _, r := range to {
		if err := c.Rcpt(r, nil); err != nil {
			var no *smtp.SMTPError
			if errors.As(err, &no) {
				return fmt.Errorf("服务器不接受收件人 %s：%s。邮件没有发出", r, clip(no.Message, 200))
			}
			return explain(err)
		}
	}
	w, err := c.Data()
	if err != nil {
		return explain(err)
	}
	if _, err := w.Write(raw); err != nil {
		return explain(err) // without its end the mail is not accepted
	}
	if err := w.Close(); err != nil {
		var no *smtp.SMTPError
		if errors.As(err, &no) {
			return explain(err)
		}
		return errUnsure
	}
	c.Quit()
	return nil
}

// Send sends a letter. note tells of trouble after it was sent.
func (s *Service) Send(ctx context.Context, l letter) (note string, err error) {
	a, err := s.store.Get(l.Account)
	if err != nil {
		return "", err
	}
	b := s.box(a.ID)
	p, err := s.prepare(ctx, b, l)
	if err != nil {
		return "", err
	}
	var to []string
	for _, x := range slices.Concat(p.to, p.cc, p.bcc) {
		if !slices.ContainsFunc(to, func(o string) bool { return strings.EqualFold(o, x.Addr) }) {
			to = append(to, x.Addr)
		}
	}
	if len(to) == 0 {
		return "", errors.New("请填写收件人")
	}
	id, now := messageID(a.Email), time.Now()
	raw := build(a, l, p.to, p.cc, nil, id, now, p.files)
	cr, err := s.credential(ctx, a)
	if err != nil {
		return "", err
	}
	c, err := s.net.smtp(ctx, a, cr)
	if err != nil {
		return "", s.failed(a, err)
	}
	if err := submit(ctx, c, a.Email, to, raw); err != nil {
		return "", err
	}
	// Sent. Nothing below may look like a failure to send.
	s.uploads.drop(l.Uploads...)
	if err := s.file(ctx, a, b, id, build(a, l, p.to, p.cc, p.bcc, id, now, p.files)); err != nil {
		note = "邮件已发出，但没能存进「已发送」：" + explain(err).Error()
	}
	if l.Draft != nil {
		b.Delete(ctx, l.Draft.Folder, []uint32{l.Draft.UID})
	}
	if l.Answer != nil {
		b.Flag(ctx, l.Answer.Folder, []uint32{l.Answer.UID}, imap.FlagAnswered, true)
	}
	return note, nil
}

// How long servers get to save a sent mail themselves.
var settle = []time.Duration{500 * time.Millisecond, 2500 * time.Millisecond}

// file keeps one copy among the sent mail.
func (s *Service) file(ctx context.Context, a Account, b *box, id string, raw []byte) error {
	if a.Provider == "gmail" || a.Provider == microsoft {
		return nil // always save it
	}
	folder, err := b.role(ctx, "sent", "已发送")
	if err != nil {
		return err
	}
	for _, d := range settle {
		time.Sleep(d)
		if uid, err := b.Find(ctx, folder, id); err != nil || uid != 0 {
			return err
		}
	}
	_, err = b.Append(ctx, folder, raw, imap.FlagSeen)
	return err
}

// SaveDraft stores a letter among the drafts, in place of the one it was
// opened from, and returns where it is now.
func (s *Service) SaveDraft(ctx context.Context, l letter) (*ref, error) {
	a, err := s.store.Get(l.Account)
	if err != nil {
		return nil, err
	}
	b := s.box(a.ID)
	p, err := s.prepare(ctx, b, l)
	if err != nil {
		return nil, err
	}
	folder, err := b.role(ctx, "drafts", "草稿箱")
	if err != nil {
		return nil, err
	}
	id := messageID(a.Email)
	uid, err := b.Append(ctx, folder, build(a, l, p.to, p.cc, p.bcc, id, time.Now(), p.files), imap.FlagDraft, imap.FlagSeen)
	if err != nil {
		return nil, err
	}
	if uid == 0 {
		uid, _ = b.Find(ctx, folder, id)
	}
	if l.Draft != nil {
		b.Delete(ctx, l.Draft.Folder, []uint32{l.Draft.UID})
	}
	if uid == 0 {
		return nil, nil
	}
	return &ref{Folder: folder, UID: uid}, nil
}
