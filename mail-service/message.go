package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/mail"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message"
)

// part is a leaf of a message, at an IMAP path such as 1.2.
type part struct {
	path     []int
	kind     string // text/plain
	charset  string
	encoding string
	name     string
	cid      string
	attached bool // Content-Disposition: attachment
	size     int64
	data     []byte // encoded, when already fetched
}

func (p part) id() string {
	s := []string{}
	for _, n := range p.path {
		s = append(s, strconv.Itoa(n))
	}
	return strings.Join(s, ".")
}

var partPattern = regexp.MustCompile(`^[1-9]\d{0,3}(\.[1-9]\d{0,3}){0,15}$`)

func parsePart(s string) ([]int, error) {
	if !partPattern.MatchString(s) {
		return nil, userError{"附件编号无效"}
	}
	var out []int
	for _, x := range strings.Split(s, ".") {
		n, _ := strconv.Atoi(x)
		out = append(out, n)
	}
	return out, nil
}

// Attachment as listed below a message.
type Attachment struct {
	Part string `json:"part"`
	Name string `json:"name"`
	Type string `json:"type"`
	Size int64  `json:"size"` // roughly: before decoding, scaled
}

// Message as shown. HTML is safe to insert (see clean).
type Message struct {
	UID         uint32       `json:"uid"`
	Subject     string       `json:"subject"`
	From        []Person     `json:"from"`
	To          []Person     `json:"to"`
	Cc          []Person     `json:"cc"`
	Bcc         []Person     `json:"bcc"`
	ReplyTo     []Person     `json:"replyTo"`
	Date        int64        `json:"date"`
	MessageID   string       `json:"messageId"`
	References  string       `json:"references"`
	InReplyTo   string       `json:"inReplyTo"`
	HTML        string       `json:"html"`
	Text        string       `json:"text"`
	Remote      bool         `json:"remote"` // pictures from elsewhere were left out
	Cut         bool         `json:"cut"`    // too long to show in full
	Attachments []Attachment `json:"attachments"`
}

func structure(bs imap.BodyStructure) []part {
	out := []part{}
	bs.Walk(func(path []int, x imap.BodyStructure) bool {
		s, ok := x.(*imap.BodyStructureSinglePart)
		if !ok {
			return true
		}
		p := part{path: slices.Clone(path), kind: s.MediaType(), encoding: s.Encoding, cid: strings.Trim(s.ID, "<> "), size: int64(s.Size)}
		for k, v := range s.Params {
			if strings.EqualFold(k, "charset") {
				p.charset = v
			}
		}
		p.name = decodeHeader(s.Filename())
		if d := s.Disposition(); d != nil {
			p.attached = strings.EqualFold(d.Value, "attachment")
		}
		if s.MessageRFC822 != nil && p.name == "" && s.MessageRFC822.Envelope != nil {
			p.name = decodeHeader(s.MessageRFC822.Envelope.Subject) + ".eml"
		}
		out = append(out, p)
		return true
	})
	return out
}

// parse finds the parts of a whole message, for servers whose
// BODYSTRUCTURE cannot be read. Paths are the same as there.
func parse(raw []byte) []part {
	out := []part{}
	// Without the charset reader the data stays as it was sent.
	e, err := message.ReadWithOptions(bytes.NewReader(raw), &message.ReadOptions{MaxHeaderBytes: 1 << 20})
	if e == nil || err != nil && !message.IsUnknownCharset(err) && !message.IsUnknownEncoding(err) {
		return out
	}
	e.Walk(func(path []int, x *message.Entity, err error) error {
		if x == nil || err != nil && !message.IsUnknownCharset(err) && !message.IsUnknownEncoding(err) {
			return nil
		}
		kind, params, _ := x.Header.ContentType()
		if strings.HasPrefix(kind, "multipart/") {
			return nil
		}
		p := part{kind: strings.ToLower(kind), cid: strings.Trim(x.Header.Get("Content-Id"), "<> ")}
		for _, n := range path {
			p.path = append(p.path, n+1)
		}
		if len(p.path) == 0 {
			p.path = []int{1}
		}
		disp, dp, _ := mime.ParseMediaType(x.Header.Get("Content-Disposition"))
		p.attached = disp == "attachment"
		p.name = decodeHeader(dp["filename"])
		if p.name == "" {
			p.name = decodeHeader(params["name"])
		}
		p.data, _ = io.ReadAll(io.LimitReader(x.Body, mailLimit))
		if p.data == nil {
			p.data = []byte{}
		}
		// go-message has decoded the body, and text into UTF-8.
		p.encoding, p.charset, p.size = "8bit", "utf-8", int64(len(p.data))
		out = append(out, p)
		return nil
	})
	return out
}

// choose picks what to show: the last HTML and the plain parts that are not
// attachments, and lists the rest.
func choose(parts []part) (html, text *part, inline map[string]*part, rest []*part) {
	inline = map[string]*part{}
	for i := range parts {
		p := &parts[i]
		body := !p.attached && p.name == ""
		switch {
		case p.kind == "text/html" && body && html == nil:
			html = p
		case p.kind == "text/plain" && body && text == nil:
			text = p
		default:
			if p.cid != "" && strings.HasPrefix(p.kind, "image/") {
				inline[p.cid] = p
			}
			rest = append(rest, p)
		}
	}
	return
}

const (
	inlineLimit = 1 << 20    // one picture inside the mail
	inlineTotal = 5 << 19    // all of them; an answer holds at most 4 MiB
	htmlLimit   = 1200 << 10 // of the cleaned mail
)

// Message reads a message without marking it as read. images includes the
// pictures the mail refers to elsewhere.
func (b *box) Message(ctx context.Context, folder string, uid uint32, images bool) (*Message, error) {
	var out *Message
	err := b.do(ctx, folder, opTimeout, true, func(c *imapclient.Client) error {
		head := &imap.FetchItemBodySection{Specifier: imap.PartSpecifierHeader, Peek: true}
		list, err := c.Fetch(uidSet([]uint32{uid}), &imap.FetchOptions{UID: true, InternalDate: true, RFC822Size: true, BodySection: []*imap.FetchItemBodySection{head}}).Collect()
		if err != nil {
			return err
		}
		if len(list) == 0 || len(list[0].BodySection) == 0 {
			return userError{"这封邮件已不在此文件夹"}
		}
		h := header(list[0].BodySection[0].Bytes)
		out = &Message{UID: uid, Subject: decodeHeader(h.Get("Subject")), From: people(h.Get("From")), To: people(h.Get("To")), Cc: people(h.Get("Cc")),
			Bcc: people(h.Get("Bcc")), ReplyTo: people(h.Get("Reply-To")), Date: list[0].InternalDate.UnixMilli(),
			MessageID: strings.TrimSpace(h.Get("Message-Id")), References: strings.Join(strings.Fields(h.Get("References")), " "), InReplyTo: strings.TrimSpace(h.Get("In-Reply-To")), Attachments: []Attachment{}}
		if t, err := mail.ParseDate(h.Get("Date")); err == nil {
			out.Date = t.UnixMilli()
		}
		size := list[0].RFC822Size
		parts, err := b.structure(ctx, folder, uid, size)
		if err != nil {
			return err
		}
		c = b.c // structure may have reconnected
		html, text, inline, rest := choose(parts)
		load := func(p *part, limit int64) ([]byte, error) {
			if p.data == nil {
				d, err := fetchPart(c, uid, p.path, limit)
				if err != nil {
					return nil, err
				}
				p.data = d
			}
			return decodeBody(p.encoding, p.data), nil
		}
		shown := map[string]bool{}
		if html != nil {
			raw, err := load(html, textLimit)
			if err != nil {
				return err
			}
			total := 0
			picture := func(cid string) string {
				p := inline[cid]
				if p == nil || p.size > inlineLimit*4/3 || total > inlineTotal || !webImage[p.kind] {
					return ""
				}
				d, err := load(p, inlineLimit*3/2)
				if err != nil || len(d) == 0 || total+len(d)*4/3 > inlineTotal {
					return ""
				}
				total += len(d) * 4 / 3
				shown[p.id()] = true
				return "data:" + p.kind + ";base64," + base64.StdEncoding.EncodeToString(d)
			}
			out.HTML, out.Remote = clean(toUTF8(htmlCharset(html.charset, raw), raw), images, picture)
			out.Cut = html.size > textLimit
			if len(out.HTML) > htmlLimit+total {
				out.HTML, out.Cut = "", true
			}
		}
		if text != nil {
			raw, err := load(text, textLimit)
			if err != nil {
				return err
			}
			out.Text = strings.ReplaceAll(toUTF8(text.charset, raw), "\r\n", "\n")
			if r := []rune(out.Text); len(r) > 300_000 {
				out.Text, out.Cut = string(r[:300_000]), true
			}
		} else if html != nil {
			raw, _ := load(html, textLimit)
			out.Text = clip(plain(toUTF8(htmlCharset(html.charset, raw), raw)), 300_000)
		}
		for i, p := range rest {
			if shown[p.id()] {
				continue
			}
			a := Attachment{Part: p.id(), Name: p.name, Type: p.kind, Size: p.size}
			if strings.EqualFold(p.encoding, "base64") {
				a.Size = p.size * 73 / 100
			}
			if a.Name == "" {
				a.Name = say(fmt.Sprintf("附件%d", i+1)) + extension(p.kind)
			}
			out.Attachments = append(out.Attachments, a)
		}
		return nil
	})
	return out, err
}

var webImage = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true}

func extension(kind string) string {
	switch kind {
	case "message/rfc822":
		return ".eml"
	case "text/plain":
		return ".txt"
	case "text/html":
		return ".html"
	case "text/calendar":
		return ".ics"
	case "image/jpeg":
		return ".jpg"
	}
	if l, _ := mime.ExtensionsByType(kind); len(l) > 0 {
		return l[0]
	}
	return ""
}

// structure returns the parts of a message. Runs inside do. A server whose
// answer cannot be read costs the connection, and the whole message.
func (b *box) structure(ctx context.Context, folder string, uid uint32, size int64) ([]part, error) {
	list, err := b.c.Fetch(uidSet([]uint32{uid}), &imap.FetchOptions{UID: true, BodyStructure: &imap.FetchItemBodyStructure{Extended: true}}).Collect()
	if err == nil && len(list) == 1 && list[0].BodyStructure != nil {
		return structure(list[0].BodyStructure), nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if size > mailLimit {
		return nil, userError{"这封邮件太大，无法显示"}
	}
	if err != nil {
		var no *imap.Error
		if !errors.As(err, &no) {
			b.drop()
			if err := b.once(ctx, folder, func(*imapclient.Client) error { return nil }); err != nil {
				return nil, err
			}
		}
	}
	raw, err := fetchPart(b.c, uid, nil, 0)
	if err != nil {
		return nil, err
	}
	return parse(raw), nil
}

// fetchPart reads a part as sent, the whole message without a path, at most
// limit bytes unless 0.
func fetchPart(c *imapclient.Client, uid uint32, path []int, limit int64) ([]byte, error) {
	s := &imap.FetchItemBodySection{Part: path, Peek: true}
	if limit > 0 {
		s.Partial = &imap.SectionPartial{Offset: 0, Size: limit}
	}
	list, err := c.Fetch(uidSet([]uint32{uid}), &imap.FetchOptions{UID: true, BodySection: []*imap.FetchItemBodySection{s}}).Collect()
	if err != nil {
		return nil, err
	}
	if len(list) == 0 || len(list[0].BodySection) == 0 {
		return nil, userError{"这封邮件已不在此文件夹"}
	}
	return list[0].BodySection[0].Bytes, nil
}

// File reads an attachment.
func (b *box) File(ctx context.Context, folder string, uid uint32, id string) (name, kind string, data []byte, err error) {
	path, err := parsePart(id)
	if err != nil {
		return "", "", nil, err
	}
	err = b.do(ctx, folder, fileTimeout, true, func(c *imapclient.Client) error {
		parts, err := b.structure(ctx, folder, uid, 0)
		if err != nil {
			return err
		}
		i := slices.IndexFunc(parts, func(p part) bool { return slices.Equal(p.path, path) })
		if i < 0 {
			return userError{"找不到这个附件"}
		}
		p := parts[i]
		if p.data == nil {
			if p.data, err = fetchPart(b.c, uid, p.path, 0); err != nil {
				return err
			}
		}
		name, kind, data = p.name, p.kind, decodeBody(p.encoding, p.data)
		if name == "" {
			name = say("附件") + extension(p.kind)
		}
		return nil
	})
	return
}
