package main

import (
	"regexp"
	"strings"

	"github.com/microcosm-cc/bluemonday"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// Mail is written by strangers. clean keeps text, tables, pictures and plain
// styling; scripts, forms, frames, style sheets, anything positioned over
// the page and every url() go. The view adds two more barriers (design.md).
var policy = func() *bluemonday.Policy {
	p := bluemonday.NewPolicy()
	p.AllowElements("a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "big", "blockquote", "br", "caption", "center", "cite", "code",
		"col", "colgroup", "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "font", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
		"header", "hr", "i", "img", "ins", "kbd", "li", "main", "mark", "nav", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s", "samp", "section", "small",
		"span", "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "time", "tr", "tt", "u", "ul", "var", "wbr")
	p.AllowNoAttrs().OnElements("a", "font", "span", "img", "del", "ins", "q", "bdo", "abbr")
	size := regexp.MustCompile(`^\d{1,4}(\.\d+)?(px|%)?$`)
	color := regexp.MustCompile(`(?i)^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s,.%]+\))$`)
	p.AllowAttrs("width", "height").Matching(size).Globally()
	p.AllowAttrs("bgcolor", "color").Matching(color).Globally()
	p.AllowAttrs("align", "valign").Matching(regexp.MustCompile(`(?i)^[a-z]{3,10}$`)).Globally()
	p.AllowAttrs("border", "cellpadding", "cellspacing", "colspan", "rowspan", "span", "start").Matching(regexp.MustCompile(`^\d{1,3}$`)).Globally()
	p.AllowAttrs("size").Matching(regexp.MustCompile(`^[+-]?\d$`)).OnElements("font")
	p.AllowAttrs("face").Matching(regexp.MustCompile(`^[^<>"&;]{1,200}$`)).OnElements("font")
	p.AllowAttrs("dir").Matching(regexp.MustCompile(`(?i)^(ltr|rtl|auto)$`)).Globally()
	p.AllowAttrs("alt", "title").Globally()
	p.AllowAttrs("href").OnElements("a")
	p.AllowAttrs("src").OnElements("img")
	p.AllowURLSchemes("http", "https", "mailto")
	p.AllowDataURIImages()
	p.RequireParseableURLs(true)
	// No position, z-index, transform, content, url() or @rules. Values are
	// checked as a whole; escapes and comments never pass.
	value := regexp.MustCompile(`(?i)^(?:[a-z0-9#%.,'"\s!+-]|rgba?\([\d\s,.%/]+\)|hsla?\([\d\s,.%/a-z]+\)){1,300}$`)
	p.AllowStyles("background-color", "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-style", "border-width",
		"border-radius", "border-collapse", "border-spacing", "box-sizing", "clear", "color", "direction", "display", "float", "font", "font-family", "font-size",
		"font-style", "font-weight", "height", "letter-spacing", "line-height", "list-style-type", "margin", "margin-top", "margin-right", "margin-bottom",
		"margin-left", "max-width", "max-height", "min-width", "min-height", "opacity", "overflow", "padding", "padding-top", "padding-right", "padding-bottom",
		"padding-left", "table-layout", "text-align", "text-decoration", "text-indent", "text-transform", "vertical-align", "white-space", "width",
		"word-break", "word-spacing", "word-wrap", "overflow-wrap").Matching(value).Globally()
	// "background: #fff" is common; pictures in it are not worth the risk.
	p.AllowStyles("background").Matching(color).Globally()
	return p
}()

var dataImage = regexp.MustCompile(`^data:image/(png|jpeg|gif|webp);base64,`)

// clean makes a mail's HTML safe to insert into the view. picture returns
// the data address of a picture sent along, by its Content-ID. Without
// images, pictures from elsewhere are left out, and remote tells of them.
func clean(source string, images bool, picture func(cid string) string) (out string, remote bool) {
	doc, err := html.Parse(strings.NewReader(source))
	if err != nil {
		return "", false
	}
	var body *html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.DataAtom == atom.Body && body == nil {
			body = n
		}
		if n.DataAtom == atom.Img {
			var keep []html.Attribute
			for _, a := range n.Attr {
				if a.Key != "src" {
					keep = append(keep, a)
					continue
				}
				src := strings.TrimSpace(a.Val)
				low := strings.ToLower(src)
				switch {
				case strings.HasPrefix(low, "cid:"):
					a.Val = picture(unescape(src[4:]))
				case strings.HasPrefix(low, "//"):
					src = "https:" + src
					fallthrough
				case strings.HasPrefix(low, "http:"), strings.HasPrefix(low, "https:"):
					// The view loads over HTTPS only.
					a.Val = "https" + src[strings.Index(src, ":"):]
					if !images {
						remote, a.Val = true, ""
					}
				case dataImage.MatchString(low):
				default:
					a.Val = ""
				}
				if a.Val != "" {
					keep = append(keep, a)
				}
			}
			n.Attr = keep
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	if body == nil {
		return "", remote
	}
	var b strings.Builder
	// The body's own colours, as an outer element.
	wrap := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	for _, a := range body.Attr {
		if a.Key == "bgcolor" || a.Key == "style" || a.Key == "dir" {
			wrap.Attr = append(wrap.Attr, a)
		}
	}
	for c := body.FirstChild; c != nil; c = body.FirstChild {
		body.RemoveChild(c)
		wrap.AppendChild(c)
	}
	if html.Render(&b, wrap) != nil {
		return "", remote
	}
	return policy.Sanitize(b.String()), remote
}

func unescape(cid string) string {
	return strings.NewReplacer("%40", "@", "%24", "$", "%2B", "+", "%2b", "+").Replace(strings.TrimSpace(cid))
}

var metaCharset = regexp.MustCompile(`(?i)<meta[^>]+charset\s*=\s*["']?([a-z0-9_-]+)`)

// htmlCharset is the declared charset, or the one the page names itself.
func htmlCharset(declared string, b []byte) string {
	if declared != "" {
		return declared
	}
	if m := metaCharset.FindSubmatch(b[:min(len(b), 4096)]); m != nil {
		return string(m[1])
	}
	return ""
}

var (
	blank  = regexp.MustCompile(`[ \t\x{00A0}]+`)
	indent = regexp.MustCompile(`\n[ \t]+`)
	blanks = regexp.MustCompile(`\n[ \t]*(\n[ \t]*)+`)
)

// plain is the text of a mail that has HTML only, to quote in a reply.
func plain(source string) string {
	doc, err := html.Parse(strings.NewReader(source))
	if err != nil {
		return ""
	}
	var b strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		switch {
		case n.Type == html.TextNode:
			b.WriteString(blank.ReplaceAllString(strings.NewReplacer("\r", " ", "\n", " ").Replace(n.Data), " "))
			return
		case n.Type == html.ElementNode && (n.DataAtom == atom.Style || n.DataAtom == atom.Script || n.DataAtom == atom.Head):
			return
		case n.DataAtom == atom.Br:
			b.WriteString("\n")
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		switch n.DataAtom {
		case atom.P, atom.Div, atom.Tr, atom.Li, atom.H1, atom.H2, atom.H3, atom.H4, atom.Table, atom.Blockquote:
			b.WriteString("\n")
		case atom.Td, atom.Th:
			b.WriteString(" ")
		}
	}
	walk(doc)
	text := indent.ReplaceAllString(b.String(), "\n")
	return strings.TrimSpace(blanks.ReplaceAllString(text, "\n\n"))
}
