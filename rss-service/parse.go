package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"mime"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

type Feed struct {
	Title string
	Site  string
	Items []Item
}

type Item struct {
	ID      string `json:"id"` // seven characters
	Title   string `json:"title"`
	Link    string `json:"link,omitempty"`
	Author  string `json:"author,omitempty"`
	Time    int64  `json:"time"`              // Unix ms; when first seen if undated
	Undated bool   `json:"undated,omitempty"` // the feed gives no time
	Summary string `json:"summary,omitempty"`
	HTML    string `json:"html,omitempty"`

	key string // what the feed itself tells items apart by
}

const (
	maxItems = 100
	maxHTML  = 300 << 10
)

var errNotFeed = errors.New("这不是订阅源")

// node is an element of the document with its text and children in order.
type node struct {
	space, name string
	attrs       []xml.Attr
	parts       []any // string or *node
}

func (n *node) attr(name string) string {
	for _, a := range n.attrs {
		if a.Name.Local == name {
			return strings.TrimSpace(a.Value)
		}
	}
	return ""
}
func (n *node) text() string {
	var b strings.Builder
	for _, p := range n.parts {
		switch p := p.(type) {
		case string:
			b.WriteString(p)
		case *node:
			b.WriteString(p.text())
		}
	}
	return strings.TrimSpace(b.String())
}

// Name spaces are matched loosely: feeds spell them in many ways.
func is(n *node, prefix, name string) bool {
	if n.name != name {
		return false
	}
	s := strings.ToLower(n.space)
	switch prefix {
	case "":
		return s == "" || strings.Contains(s, "purl.org/rss") || strings.Contains(s, "netscape.com/rdf") || strings.Contains(s, "atom") && !strings.Contains(s, "itunes") || strings.Contains(s, "backend.userland.com")
	case "content":
		return s == "content" || strings.Contains(s, "modules/content")
	case "dc":
		return s == "dc" || strings.Contains(s, "purl.org/dc")
	case "media":
		return s == "media" || strings.Contains(s, "search.yahoo.com/mrss")
	}
	return false
}
func (n *node) all(prefix, name string) []*node {
	var out []*node
	for _, p := range n.parts {
		if c, ok := p.(*node); ok && is(c, prefix, name) {
			out = append(out, c)
		}
	}
	return out
}
func (n *node) get(prefix, name string) string {
	for _, c := range n.all(prefix, name) {
		if t := c.text(); t != "" {
			return t
		}
	}
	return ""
}

// markup writes the children of an xhtml element back as HTML.
func (n *node) markup(b *strings.Builder) {
	for _, p := range n.parts {
		switch p := p.(type) {
		case string:
			b.WriteString(html.EscapeString(p))
		case *node:
			b.WriteString("<" + p.name)
			for _, a := range p.attrs {
				if a.Name.Space == "" {
					b.WriteString(" " + a.Name.Local + `="` + html.EscapeString(a.Value) + `"`)
				}
			}
			b.WriteString(">")
			p.markup(b)
			switch p.name {
			case "br", "img", "hr", "input", "source", "wbr", "col":
			default:
				b.WriteString("</" + p.name + ">")
			}
		}
	}
}

// clean makes the bytes readable for the XML parser: no control characters,
// and valid UTF-8 unless another encoding is declared.
func clean(b []byte, contentType string) []byte {
	b = bytes.TrimPrefix(b, []byte("\xef\xbb\xbf"))
	if bytes.HasPrefix(b, []byte("\xff\xfe")) || bytes.HasPrefix(b, []byte("\xfe\xff")) {
		if r, err := charset.NewReaderLabel("utf-16", bytes.NewReader(b)); err == nil {
			if u, err := io.ReadAll(r); err == nil {
				b = bytes.TrimPrefix(u, []byte("\xef\xbb\xbf"))
				// The declaration still says utf-16.
				if i := bytes.Index(b, []byte("?>")); i > 0 && bytes.HasPrefix(b, []byte("<?xml")) {
					b = b[i+2:]
				}
			}
		}
	}
	head := b[:min(len(b), 200)]
	declared := bytes.Contains(head, []byte("encoding=")) && !bytes.Contains(bytes.ToLower(head), []byte("utf-8"))
	if !declared && !utf8.Valid(b) {
		if _, p, _ := mime.ParseMediaType(contentType); p["charset"] != "" && !strings.EqualFold(p["charset"], "utf-8") {
			if r, err := charset.NewReaderLabel(p["charset"], bytes.NewReader(b)); err == nil {
				if u, err := io.ReadAll(r); err == nil {
					b = u
				}
			}
		}
		b = bytes.ToValidUTF8(b, []byte("�"))
	}
	// Bytes, not characters: the encoding may be another one.
	return slices.DeleteFunc(slices.Clone(b), func(c byte) bool { return c < 0x20 && c != '\t' && c != '\n' && c != '\r' })
}

func parseXML(b []byte) (*node, error) {
	d := xml.NewDecoder(bytes.NewReader(b))
	d.Strict = false
	d.Entity = xml.HTMLEntity
	d.CharsetReader = charset.NewReaderLabel
	root := &node{}
	stack := []*node{root}
	for {
		t, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			// A feed cut off in the middle still has its first items.
			if len(root.parts) > 0 {
				break
			}
			return nil, err
		}
		top := stack[len(stack)-1]
		switch t := t.(type) {
		case xml.StartElement:
			if len(stack) > 200 {
				return nil, errNotFeed
			}
			n := &node{space: t.Name.Space, name: t.Name.Local, attrs: append([]xml.Attr(nil), t.Attr...)}
			top.parts = append(top.parts, n)
			stack = append(stack, n)
		case xml.EndElement:
			// Unclosed elements end with the one around them.
			for i := len(stack) - 1; i > 0; i-- {
				if stack[i].name == t.Name.Local {
					stack = stack[:i]
					break
				}
			}
		case xml.CharData:
			top.parts = append(top.parts, string(t))
		}
	}
	for _, p := range root.parts {
		if n, ok := p.(*node); ok {
			return n, nil
		}
	}
	return nil, errNotFeed
}

// Parse reads RSS 0.9x–2.0, RSS 1.0, Atom and JSON Feed.
func Parse(b []byte, contentType, address string) (*Feed, error) {
	b = clean(b, contentType)
	start := bytes.TrimSpace(b[:min(len(b), 2000)])
	if bytes.HasPrefix(start, []byte("{")) {
		return parseJSON(b, address)
	}
	if low := bytes.ToLower(start); !bytes.HasPrefix(start, []byte("<")) || bytes.HasPrefix(low, []byte("<!doctype html")) || bytes.HasPrefix(low, []byte("<html")) {
		return nil, errNotFeed
	}
	root, err := parseXML(b)
	if err != nil {
		return nil, errNotFeed
	}
	base, _ := url.Parse(address)
	f := &Feed{}
	switch {
	case root.name == "feed":
		f.Title = atomText(root, "title", true)
		f.Site = resolve(base, atomLink(root))
		for _, e := range root.all("", "entry") {
			f.add(base, atomItem(e))
		}
	case strings.EqualFold(root.name, "rss") || root.name == "RDF":
		list := root.all("", "channel")
		if len(list) == 0 {
			return nil, errNotFeed
		}
		c := list[0]
		f.Title = plain(c.get("", "title"), 200)
		f.Site = resolve(base, rssLink(c))
		items := append(c.all("", "item"), root.all("", "item")...)
		for _, e := range items {
			f.add(base, rssItem(e))
		}
	default:
		return nil, errNotFeed
	}
	return f, nil
}

func (f *Feed) add(base *url.URL, it Item) {
	key := it.key
	it.key = ""
	it.Link = resolve(base, it.Link)
	if key == "" {
		key = it.Link
	}
	if key == "" {
		key = it.Title + it.HTML
	}
	if key == "" || len(f.Items) >= maxItems {
		return
	}
	it.ID = itemID(key)
	for _, o := range f.Items {
		if o.ID == it.ID {
			return
		}
	}
	if len(it.HTML) > maxHTML {
		it.HTML = strings.ToValidUTF8(it.HTML[:maxHTML], "") + "<p>（内容太长，后面的请看原文）</p>" // 原文，界面里再翻译
	}
	it.Summary = plain(it.HTML, 120)
	if it.Title == "" {
		it.Title = plain(it.HTML, 60)
	}
	if it.Title == "" {
		it.Title = "无标题"
	}
	it.Undated = it.Time == 0
	f.Items = append(f.Items, it)
}

// itemID is short because the ids of read items are synced.
func itemID(key string) string {
	sum := sha256.Sum256([]byte(key))
	s := strconv.FormatUint(binary.BigEndian.Uint64(sum[:])%78364164096, 36) // 36^7
	return strings.Repeat("0", 7-len(s)) + s
}

func resolve(base *url.URL, link string) string {
	link = strings.TrimSpace(link)
	if link == "" || base == nil {
		return ""
	}
	u, err := base.Parse(link)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || len(link) > 2000 {
		return ""
	}
	return u.String()
}

func rssLink(n *node) string {
	for _, l := range n.all("", "link") {
		// <atom:link rel="self"> stands beside the real one.
		if t := l.text(); t != "" {
			return t
		}
	}
	for _, l := range n.all("", "link") {
		if h := l.attr("href"); h != "" && (l.attr("rel") == "" || l.attr("rel") == "alternate") {
			return h
		}
	}
	return ""
}

func rssItem(n *node) Item {
	it := Item{Title: plain(n.get("", "title"), 300), Link: rssLink(n), Author: plain(first(n.get("dc", "creator"), n.get("", "author")), 80), Time: parseTime(first(n.get("", "pubDate"), n.get("dc", "date"), n.get("", "published")))}
	guid := n.get("", "guid")
	if it.Link == "" && strings.HasPrefix(guid, "http") {
		it.Link = guid
	}
	it.HTML = first(n.get("content", "encoded"), n.get("", "description"), media(n))
	it.key = guid
	return it
}

func atomLink(n *node) string {
	other := ""
	for _, l := range n.all("", "link") {
		switch l.attr("rel") {
		case "", "alternate":
			if h := l.attr("href"); h != "" {
				return h
			}
		case "self", "edit", "replies", "hub", "enclosure", "next":
		default:
			other = l.attr("href")
		}
	}
	return other
}

// atomText reads a text construct as HTML, or as plain text.
func atomText(n *node, name string, asText bool) string {
	for _, c := range n.all("", name) {
		out := ""
		switch kind := c.attr("type"); kind {
		case "xhtml", "application/xhtml+xml":
			var b strings.Builder
			c.markup(&b)
			out = b.String()
		case "html", "text/html":
			out = c.text()
		default:
			out = html.EscapeString(c.text())
			// Not declared, but HTML all the same.
			if t := c.text(); kind == "" && strings.Contains(t, "</") {
				out = t
			}
		}
		if strings.TrimSpace(out) == "" {
			continue
		}
		if asText {
			return plain(out, 300)
		}
		return out
	}
	return ""
}

func atomItem(n *node) Item {
	it := Item{Title: atomText(n, "title", true), Link: atomLink(n), Time: parseTime(first(n.get("", "published"), n.get("", "updated"), n.get("", "issued"), n.get("", "modified")))}
	for _, a := range n.all("", "author") {
		it.Author = plain(html.EscapeString(first(a.get("", "name"), a.text())), 80)
	}
	it.HTML = first(atomText(n, "content", false), atomText(n, "summary", false), media(n))
	it.key = n.get("", "id")
	return it
}

// media is the picture and description of a video feed.
func media(n *node) string {
	for _, g := range append(n.all("media", "group"), n) {
		out := ""
		for _, t := range g.all("media", "thumbnail") {
			if u := t.attr("url"); u != "" {
				out = `<p><img src="` + html.EscapeString(u) + `"></p>`
				break
			}
		}
		if d := g.get("media", "description"); d != "" {
			out += "<p>" + strings.ReplaceAll(html.EscapeString(d), "\n", "<br>") + "</p>"
		}
		if out != "" {
			return out
		}
	}
	return ""
}

func parseJSON(b []byte, address string) (*Feed, error) {
	var r struct {
		Version string `json:"version"`
		Title   string `json:"title"`
		Home    string `json:"home_page_url"`
		Items   []struct {
			ID        json.RawMessage `json:"id"`
			URL       string          `json:"url"`
			Title     string          `json:"title"`
			HTML      string          `json:"content_html"`
			Text      string          `json:"content_text"`
			Summary   string          `json:"summary"`
			Published string          `json:"date_published"`
			Modified  string          `json:"date_modified"`
			Author    struct {
				Name string `json:"name"`
			} `json:"author"`
			Authors []struct {
				Name string `json:"name"`
			} `json:"authors"`
		} `json:"items"`
	}
	if json.Unmarshal(b, &r) != nil || !strings.Contains(r.Version, "jsonfeed.org") {
		return nil, errNotFeed
	}
	base, _ := url.Parse(address)
	f := &Feed{Title: cut(r.Title, 200), Site: resolve(base, r.Home)}
	for _, i := range r.Items {
		text := first(i.Text, i.Summary)
		it := Item{Title: cut(i.Title, 300), Link: i.URL, Author: i.Author.Name, Time: parseTime(first(i.Published, i.Modified)), HTML: i.HTML}
		if it.HTML == "" && text != "" {
			it.HTML = "<p>" + strings.ReplaceAll(html.EscapeString(text), "\n", "<br>") + "</p>"
		}
		if len(i.Authors) > 0 {
			it.Author = i.Authors[0].Name
		}
		it.Author = cut(it.Author, 80)
		if it.key = strings.Trim(string(i.ID), `"`); it.key == "null" {
			it.key = ""
		}
		f.add(base, it)
	}
	return f, nil
}

func first(list ...string) string {
	for _, s := range list {
		if strings.TrimSpace(s) != "" {
			return s
		}
	}
	return ""
}

func cut(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > n {
		return strings.TrimSpace(string(r[:n])) + "…"
	}
	return s
}

// plain is the text of an HTML fragment, at most n characters.
func plain(s string, n int) string {
	if !strings.ContainsAny(s, "<&") {
		return cut(s, n)
	}
	z := html.NewTokenizer(strings.NewReader(s))
	var b strings.Builder
	skip := ""
	for b.Len() < n*8 {
		switch z.Next() {
		case html.ErrorToken:
			return cut(b.String(), n)
		case html.StartTagToken:
			name, _ := z.TagName()
			if t := string(name); skip == "" && (t == "script" || t == "style") {
				skip = t
			}
			b.WriteByte(' ')
		case html.EndTagToken:
			if name, _ := z.TagName(); string(name) == skip {
				skip = ""
			}
		case html.TextToken:
			if skip == "" {
				b.Write(z.Text())
			}
		}
	}
	// Titles are often escaped twice.
	return cut(b.String(), n)
}

var layouts = []string{
	time.RFC3339Nano, "2006-01-02T15:04:05Z0700", "2006-01-02T15:04Z07:00", "2006-01-02T15:04:05", "2006-01-02 15:04:05 -0700", "2006-01-02 15:04:05", "2006-01-02 15:04", "2006-01-02", "2006/01/02 15:04:05",
	"2 Jan 2006 15:04:05 -0700", "2 Jan 2006 15:04:05 MST", "2 Jan 2006 15:04 -0700", "2 Jan 2006 15:04 MST", "2 Jan 2006 15:04:05", "2 Jan 2006",
	"2 January 2006 15:04:05 -0700", "2 January 2006 15:04:05 MST", "2 Jan 06 15:04:05 -0700", "2 Jan 06 15:04:05 MST", "Jan 2, 2006 15:04:05 MST", "Jan 2 15:04:05 2006", "January 2, 2006",
}

// Go knows the offset of no zone but the local one.
var offsets = map[string]string{"GMT": "+0000", "UTC": "+0000", "UT": "+0000", "Z": "+0000", "EST": "-0500", "EDT": "-0400", "CST": "-0600", "CDT": "-0500", "MST": "-0700", "MDT": "-0600", "PST": "-0800", "PDT": "-0700", "JST": "+0900", "CET": "+0100", "CEST": "+0200", "BST": "+0100", "IST": "+0530"}

func parseTime(s string) int64 {
	s = strings.Join(strings.Fields(s), " ")
	if s == "" {
		return 0
	}
	// The weekday is often wrong or in another language.
	if i := strings.Index(s, ","); i > 0 && i < 12 && !strings.ContainsAny(s[:i], "0123456789") {
		s = strings.TrimSpace(s[i+1:])
	} else if a, rest, ok := strings.Cut(s, " "); ok && len(a) == 3 && strings.Contains("MonTueWedThuFriSatSun", a) {
		s = rest
	}
	if i := strings.LastIndex(s, " "); i > 0 {
		if o, ok := offsets[strings.ToUpper(s[i+1:])]; ok {
			s = s[:i+1] + o
		}
	}
	s = strings.Replace(s, "Sept ", "Sep ", 1)
	for _, l := range layouts {
		if t, err := time.Parse(l, s); err == nil {
			if t.Year() < 1990 || t.Year() > 2200 {
				return 0
			}
			return t.UnixMilli()
		}
	}
	return 0
}
