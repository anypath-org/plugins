package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"errors"
	"io"
	"net/textproto"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

const (
	pageSize    = 50
	opTimeout   = 60 * time.Second
	fileTimeout = 5 * time.Minute
	// A connection unused for this long is tried before it is relied on.
	staleAfter = 20 * time.Second
	textLimit  = 4 << 20 // of one text part, encoded
	mailLimit  = 40 << 20
)

// box is one account's connection for what the user does. Commands run one
// at a time: they share the selected folder.
type box struct {
	open func(context.Context) (*imapclient.Client, error)

	mu       sync.Mutex
	c        *imapclient.Client
	cur      atomic.Pointer[imapclient.Client] // same, readable without mu
	selected string
	used     time.Time
}

func (b *box) close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.drop()
}

func (b *box) drop() {
	if b.c != nil {
		b.c.Close()
		b.c, b.selected = nil, ""
		b.cur.Store(nil)
	}
}

// do runs f with folder selected ("" for none). repeat allows running f
// again when the connection turns out to be gone; never for changes that
// would then happen twice.
func (b *box) do(ctx context.Context, folder string, limit time.Duration, repeat bool, f func(*imapclient.Client) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	stop := context.AfterFunc(ctx, func() {
		if c := b.cur.Load(); c != nil {
			c.Close()
		}
	})
	defer stop()
	if !repeat {
		b.used = time.Time{} // makes sure of the connection first
	}
	for try := 0; ; try++ {
		err := b.once(ctx, folder, f)
		var no *imap.Error
		if err == nil || errors.As(err, &no) || errors.Is(err, errUser) {
			b.used = time.Now()
			return err
		}
		b.drop()
		var auth *authError
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !repeat || try > 0 || errors.As(err, &auth) {
			return err
		}
	}
}

// errUser marks errors that say nothing about the connection.
var errUser = errors.New("")

type userError struct{ text string }

func (e userError) Error() string        { return e.text }
func (e userError) Is(target error) bool { return target == errUser }

func (b *box) once(ctx context.Context, folder string, f func(*imapclient.Client) error) error {
	if b.c != nil && time.Since(b.used) > staleAfter {
		c := b.c
		t := time.AfterFunc(8*time.Second, func() { c.Close() })
		err := c.Noop().Wait()
		t.Stop()
		if err != nil {
			b.drop()
		}
	}
	if b.c == nil {
		c, err := b.open(ctx)
		if err != nil {
			return err
		}
		b.c, b.selected = c, ""
		b.cur.Store(c)
		if ctx.Err() != nil { // the caller's close came too early for it
			return ctx.Err()
		}
	}
	c := b.c
	if folder != "" && b.selected != folder {
		b.selected = ""
		if _, err := c.Select(folder, nil).Wait(); err != nil {
			return err
		}
		b.selected = folder
	}
	return f(c)
}

// Folder of an account. Role is inbox, sent, drafts, trash, junk, archive,
// all or empty.
type Folder struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Role   string `json:"role,omitempty"`
	Unseen int    `json:"unseen"`
	Closed bool   `json:"closed,omitempty"` // holds folders only
}

var roleAttrs = map[imap.MailboxAttr]string{
	imap.MailboxAttrSent: "sent", imap.MailboxAttrDrafts: "drafts", imap.MailboxAttrTrash: "trash",
	imap.MailboxAttrJunk: "junk", imap.MailboxAttrArchive: "archive", imap.MailboxAttrAll: "all",
}

// Servers without SPECIAL-USE are read by their usual names.
var roleNames = map[string]string{
	"sent": "sent", "sent messages": "sent", "sent items": "sent", "sent mail": "sent", "已发送": "sent", "已发送邮件": "sent", "已发邮件": "sent", // 原文
	"drafts": "drafts", "draft": "drafts", "草稿": "drafts", "草稿箱": "drafts", // 原文
	"trash": "trash", "deleted messages": "trash", "deleted items": "trash", "deleted": "trash", "已删除": "trash", "已删除邮件": "trash", // 原文
	"junk": "junk", "junk email": "junk", "junk e-mail": "junk", "spam": "junk", "bulk mail": "junk", "垃圾邮件": "junk", "垃圾箱": "junk", // 原文
	"archive": "archive", "归档": "archive", // 原文
}
var roleOrder = []string{"inbox", "drafts", "sent", "archive", "junk", "trash", "", "all"}

func folders(list []*imap.ListData) []Folder {
	out := []Folder{}
	taken := map[string]bool{"inbox": true}
	for _, l := range list {
		if slices.Contains(l.Attrs, imap.MailboxAttrNonExistent) {
			continue
		}
		f := Folder{Path: l.Mailbox, Name: l.Mailbox, Closed: slices.Contains(l.Attrs, imap.MailboxAttrNoSelect)}
		if l.Delim != 0 {
			f.Name = l.Mailbox[strings.LastIndex(l.Mailbox, string(l.Delim))+1:]
		}
		if strings.EqualFold(l.Mailbox, "INBOX") {
			f.Role = "inbox"
		}
		for _, a := range l.Attrs {
			for k, role := range roleAttrs {
				if strings.EqualFold(string(a), string(k)) && !taken[role] && !f.Closed {
					f.Role, taken[role] = role, true
				}
			}
		}
		out = append(out, f)
	}
	for i := range out {
		if role := roleNames[strings.ToLower(out[i].Name)]; out[i].Role == "" && role != "" && !taken[role] && !out[i].Closed {
			out[i].Role, taken[role] = role, true
		}
	}
	slices.SortStableFunc(out, func(a, b Folder) int {
		return cmp.Or(slices.Index(roleOrder, a.Role)-slices.Index(roleOrder, b.Role), strings.Compare(a.Path, b.Path))
	})
	return out
}

func (b *box) list(ctx context.Context) ([]Folder, error) {
	var out []Folder
	err := b.do(ctx, "", opTimeout, true, func(c *imapclient.Client) error {
		l, err := c.List("", "*", nil).Collect()
		out = folders(l)
		return err
	})
	return out, err
}

// Folders lists the folders with their unread counts.
func (b *box) Folders(ctx context.Context) ([]Folder, error) {
	var out []Folder
	err := b.do(ctx, "", opTimeout, true, func(c *imapclient.Client) error {
		l, err := c.List("", "*", nil).Collect()
		if err != nil {
			return err
		}
		out = folders(l)
		cmds := make([]*imapclient.StatusCommand, len(out))
		for i, f := range out {
			if !f.Closed && i < 100 {
				cmds[i] = c.Status(f.Path, &imap.StatusOptions{NumUnseen: true})
			}
		}
		for i, cmd := range cmds {
			if cmd == nil {
				continue
			}
			// A folder that cannot be asked just shows no count.
			if st, err := cmd.Wait(); err == nil && st.NumUnseen != nil {
				out[i].Unseen = int(*st.NumUnseen)
			}
		}
		return nil
	})
	return out, err
}

// role returns the folder with a role, or an error naming what is missing.
func (b *box) role(ctx context.Context, role, name string) (string, error) {
	l, err := b.list(ctx)
	if err != nil {
		return "", err
	}
	for _, f := range l {
		if f.Role == role {
			return f.Path, nil
		}
	}
	return "", userError{"这个邮箱没有「" + name + "」文件夹"}
}

// Item is a row of the message list.
type Item struct {
	UID      uint32   `json:"uid"`
	From     []Person `json:"from"`
	To       []Person `json:"to"`
	Subject  string   `json:"subject"`
	Date     int64    `json:"date"` // epoch milliseconds
	Seen     bool     `json:"seen"`
	Flagged  bool     `json:"flagged"`
	Answered bool     `json:"answered"`
	Attached bool     `json:"attached"`
}

// Rows are read from header lines rather than ENVELOPE: servers differ in
// how they encode, and break, the latter for Chinese mail.
var rowHeader = &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, HeaderFields: []string{"From", "To", "Subject", "Date", "Content-Type"}, Peek: true}

func header(b []byte) textproto.MIMEHeader {
	h, _ := textproto.NewReader(bufio.NewReader(io.MultiReader(bytes.NewReader(b), strings.NewReader("\r\n\r\n")))).ReadMIMEHeader()
	if h == nil {
		h = textproto.MIMEHeader{}
	}
	return h
}

func item(m *imapclient.FetchMessageBuffer) Item {
	var raw []byte
	if len(m.BodySection) > 0 {
		raw = m.BodySection[0].Bytes
	}
	h := header(raw)
	has := func(f imap.Flag) bool {
		return slices.ContainsFunc(m.Flags, func(x imap.Flag) bool { return strings.EqualFold(string(x), string(f)) })
	}
	return Item{
		UID: uint32(m.UID), From: people(h.Get("From")), To: people(h.Get("To")), Subject: decodeHeader(h.Get("Subject")),
		Date: m.InternalDate.UnixMilli(), Seen: has(imap.FlagSeen), Flagged: has(imap.FlagFlagged), Answered: has(imap.FlagAnswered),
		Attached: strings.HasPrefix(strings.ToLower(h.Get("Content-Type")), "multipart/mixed"),
	}
}

func rows(c *imapclient.Client, set imap.NumSet) ([]Item, error) {
	list, err := c.Fetch(set, &imap.FetchOptions{UID: true, Flags: true, InternalDate: true, BodySection: []*imap.FetchItemBodySection{rowHeader}}).Collect()
	if err != nil {
		return nil, err
	}
	out := []Item{}
	for _, m := range list {
		if m.UID != 0 {
			out = append(out, item(m))
		}
	}
	slices.SortFunc(out, func(a, b Item) int { return int(int64(b.UID) - int64(a.UID)) })
	return out, nil
}

type Page struct {
	Total int    `json:"total"`
	Items []Item `json:"items"`
}

// Messages returns a page of a folder, newest first, after skipping offset.
// A query searches the whole folder on the server.
func (b *box) Messages(ctx context.Context, folder, query string, offset int) (Page, error) {
	p := Page{Items: []Item{}}
	offset = max(offset, 0)
	err := b.do(ctx, folder, opTimeout, true, func(c *imapclient.Client) error {
		if query != "" {
			uids, err := search(c, query)
			if err != nil {
				return err
			}
			p.Total = len(uids)
			uids = uids[min(offset, len(uids)):]
			uids = uids[:min(pageSize, len(uids))]
			if len(uids) == 0 {
				return nil
			}
			p.Items, err = rows(c, imap.UIDSetNum(uids...))
			return err
		}
		// Brings the count up to date.
		if err := c.Noop().Wait(); err != nil {
			return err
		}
		if m := c.Mailbox(); m != nil {
			p.Total = int(m.NumMessages)
		}
		last := p.Total - offset
		if last <= 0 {
			return nil
		}
		var err error
		p.Items, err = rows(c, imap.SeqSet{imap.SeqRange{Start: uint32(max(1, last-pageSize+1)), Stop: uint32(last)}})
		return err
	})
	return p, err
}

// search finds query in the headers and text, newest first.
func search(c *imapclient.Client, query string) ([]imap.UID, error) {
	field := func(k string) imap.SearchCriteria {
		return imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: k, Value: query}}}
	}
	d, err := c.UIDSearch(&imap.SearchCriteria{Text: []string{query}}, nil).Wait()
	var no *imap.Error
	if errors.As(err, &no) {
		// Some servers search headers only.
		d, err = c.UIDSearch(&imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{field("Subject"), field("From")}}}, nil).Wait()
	}
	if err != nil {
		return nil, err
	}
	uids := d.AllUIDs()
	slices.Sort(uids)
	slices.Reverse(uids)
	return uids, nil
}

func uidSet(uids []uint32) imap.UIDSet {
	var s imap.UIDSet
	for _, u := range uids {
		s.AddNum(imap.UID(u))
	}
	return s
}

// Flag sets or clears a flag.
func (b *box) Flag(ctx context.Context, folder string, uids []uint32, flag imap.Flag, on bool) error {
	op := imap.StoreFlagsDel
	if on {
		op = imap.StoreFlagsAdd
	}
	return b.do(ctx, folder, opTimeout, true, func(c *imapclient.Client) error {
		return c.Store(uidSet(uids), &imap.StoreFlags{Op: op, Silent: true, Flags: []imap.Flag{flag}}, nil).Close()
	})
}

func (b *box) Move(ctx context.Context, folder string, uids []uint32, to string) error {
	if folder == to {
		return nil
	}
	return b.do(ctx, folder, opTimeout, false, func(c *imapclient.Client) error {
		b.selected = "" // selected anew, for a count that is surely right
		if c.Caps().Has(imap.CapMove) {
			_, err := c.Move(uidSet(uids), to).Wait()
			return err
		}
		// Step by step: the library would send all of it at once, and delete
		// the mail even where the copy failed.
		if _, err := c.Copy(uidSet(uids), to).Wait(); err != nil {
			return err
		}
		return erase(c, uids)
	})
}

// Delete removes messages for good.
func (b *box) Delete(ctx context.Context, folder string, uids []uint32) error {
	return b.do(ctx, folder, opTimeout, false, func(c *imapclient.Client) error {
		b.selected = ""
		return erase(c, uids)
	})
}

func erase(c *imapclient.Client, uids []uint32) error {
	set := uidSet(uids)
	if err := c.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		return err
	}
	if c.Caps().Has(imap.CapUIDPlus) {
		return c.UIDExpunge(set).Close()
	}
	return c.Expunge().Close()
}

// Append stores a message and returns its UID where the server tells.
func (b *box) Append(ctx context.Context, folder string, raw []byte, flags ...imap.Flag) (uint32, error) {
	var uid uint32
	err := b.do(ctx, "", fileTimeout, false, func(c *imapclient.Client) error {
		cmd := c.Append(folder, int64(len(raw)), &imap.AppendOptions{Flags: flags, Time: time.Now()})
		if _, err := cmd.Write(raw); err != nil {
			return err
		}
		if err := cmd.Close(); err != nil {
			return err
		}
		d, err := cmd.Wait()
		if d != nil {
			uid = uint32(d.UID)
		}
		return err
	})
	return uid, err
}

// Find returns the UID of the message with this Message-ID among the latest
// of folder, 0 without one. It reads them, as not every server can search
// for the header.
func (b *box) Find(ctx context.Context, folder, messageID string) (uint32, error) {
	var uid uint32
	err := b.do(ctx, folder, opTimeout, true, func(c *imapclient.Client) error {
		uid = 0
		if err := c.Noop().Wait(); err != nil {
			return err
		}
		m := c.Mailbox()
		if m == nil || m.NumMessages == 0 {
			return nil
		}
		n := m.NumMessages
		set := imap.SeqSet{imap.SeqRange{Start: n - min(n-1, 19), Stop: n}}
		list, err := c.Fetch(set, &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{
			{Specifier: imap.PartSpecifierHeader, HeaderFields: []string{"Message-ID"}, Peek: true}}}).Collect()
		if err != nil {
			return err
		}
		for _, x := range list {
			if len(x.BodySection) > 0 && strings.TrimSpace(header(x.BodySection[0].Bytes).Get("Message-Id")) == messageID {
				uid = uint32(x.UID)
			}
		}
		return nil
	})
	return uid, err
}
