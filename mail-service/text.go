package main

import (
	"encoding/base64"
	"io"
	"mime"
	"mime/quotedprintable"
	"net/mail"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/emersion/go-message/charset"
	"golang.org/x/text/encoding/simplifiedchinese"
)

// toUTF8 converts text of a declared charset. Mail that declares none, or
// falsely claims UTF-8, is GB18030 in practice when it is not valid UTF-8.
func toUTF8(cs string, b []byte) string {
	cs = strings.ToLower(strings.Trim(strings.TrimSpace(cs), `"'`))
	switch cs {
	case "", "us-ascii", "ascii", "utf-8", "utf8", "unknown-8bit", "default", "x-unknown":
		if utf8.Valid(b) {
			return string(b)
		}
		cs = "gb18030"
	case "gb2312", "gbk", "gb_2312-80", "x-gbk", "cp936":
		// Often declared for characters only its superset has.
		cs = "gb18030"
	}
	if cs == "gb18030" {
		if out, err := simplifiedchinese.GB18030.NewDecoder().Bytes(b); err == nil {
			return string(out)
		}
	} else if r, err := charset.Reader(cs, strings.NewReader(string(b))); err == nil {
		if out, err := io.ReadAll(r); err == nil {
			return string(out)
		}
	}
	return strings.ToValidUTF8(string(b), "\uFFFD")
}

// decodeBody undoes the transfer encoding, as far as the data goes: a part
// may be cut off or broken.
func decodeBody(encoding string, b []byte) []byte {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "base64":
		clean := make([]byte, 0, len(b))
		for _, c := range b {
			if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' {
				clean = append(clean, c)
			}
		}
		out := make([]byte, base64.RawStdEncoding.DecodedLen(len(clean)))
		if len(clean)%4 == 1 {
			clean = clean[:len(clean)-1]
		}
		n, _ := base64.RawStdEncoding.Decode(out, clean)
		return out[:n]
	case "quoted-printable":
		out, _ := io.ReadAll(quotedprintable.NewReader(strings.NewReader(string(b))))
		return out
	}
	return b
}

var word = regexp.MustCompile(`=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=`)

// decodeHeader reads a header value: encoded words, or raw 8-bit text.
// Adjacent words of one charset are joined before converting, since some
// programs cut a character in two between them.
func decodeHeader(s string) string {
	s = strings.NewReplacer("\r\n", "", "\n", "", "\r", "").Replace(s)
	var out strings.Builder
	var pending []byte
	cs := ""
	flush := func() {
		if pending != nil {
			out.WriteString(toUTF8(cs, pending))
			pending = nil
		}
	}
	at := 0
	for _, m := range word.FindAllStringSubmatchIndex(s, -1) {
		between := s[at:m[0]]
		name, _, _ := strings.Cut(s[m[2]:m[3]], "*") // RFC 2231 language
		if pending == nil || strings.TrimSpace(between) != "" {
			flush()
			out.WriteString(toUTF8("", []byte(between)))
		} else if !strings.EqualFold(name, cs) {
			flush()
		}
		cs = name
		text := s[m[6]:m[7]]
		if pending == nil {
			pending = []byte{}
		}
		if strings.EqualFold(s[m[4]:m[5]], "b") {
			pending = append(pending, decodeBody("base64", []byte(text))...)
		} else {
			pending = append(pending, decodeQ(text)...)
		}
		at = m[1]
	}
	flush()
	out.WriteString(toUTF8("", []byte(s[at:])))
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7F {
			return ' '
		}
		return r
	}, strings.TrimSpace(out.String()))
}

func decodeQ(s string) []byte {
	out := make([]byte, 0, len(s))
	hex := func(c byte) int {
		return strings.IndexByte("0123456789ABCDEF", strings.ToUpper(string(c))[0])
	}
	for i := 0; i < len(s); i++ {
		switch {
		case s[i] == '_':
			out = append(out, ' ')
		case s[i] == '=' && i+2 < len(s) && hex(s[i+1]) >= 0 && hex(s[i+2]) >= 0:
			out = append(out, byte(hex(s[i+1])<<4|hex(s[i+2])))
			i += 2
		default:
			out = append(out, s[i])
		}
	}
	return out
}

// Person is a sender or recipient.
type Person struct {
	Name string `json:"name"`
	Addr string `json:"addr"`
}

var bare = regexp.MustCompile(`[^\s<>,;"']+@[^\s<>,;"']+`)

// people reads an address list. Encoded names are decoded after splitting,
// so that a comma or bracket in a name cannot forge an address.
func people(v string) []Person {
	out := []Person{}
	v = strings.TrimSpace(strings.NewReplacer("\r\n", "", "\n", "").Replace(v))
	if v == "" {
		return out
	}
	p := mail.AddressParser{WordDecoder: &mime.WordDecoder{CharsetReader: func(cs string, in io.Reader) (io.Reader, error) {
		return in, nil // never used: words are hidden below
	}}}
	// The parser would decode the words itself, one at a time.
	words := []string{}
	hidden := word.ReplaceAllStringFunc(v, func(w string) string {
		words = append(words, w)
		return "\uE000" + string(rune(0xE100+len(words)-1)) + "\uE001"
	})
	show := func(s string) string {
		for i, w := range words {
			s = strings.ReplaceAll(s, "\uE000"+string(rune(0xE100+i))+"\uE001", w)
		}
		return decodeHeader(s)
	}
	if len(words) > 4000 {
		return out
	}
	if list, err := p.ParseList(toUTF8("", []byte(hidden))); err == nil {
		for _, a := range list {
			out = append(out, Person{show(a.Name), a.Address})
		}
		return out
	}
	// Broken lists: take what looks like an address.
	for _, item := range splitList(v) {
		addr := bare.FindString(word.ReplaceAllString(item, ""))
		name := decodeHeader(strings.Trim(strings.TrimSpace(strings.NewReplacer("<"+addr+">", "", addr, "").Replace(item)), `"' `))
		if addr != "" || name != "" {
			out = append(out, Person{name, addr})
		}
	}
	return out
}

// splitList cuts at commas and semicolons outside quotes.
func splitList(v string) []string {
	quoted := false
	return strings.FieldsFunc(v, func(r rune) bool {
		if r == '"' {
			quoted = !quoted
		}
		return !quoted && (r == ',' || r == ';' || r == '，' || r == '；')
	})
}
