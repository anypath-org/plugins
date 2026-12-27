package main

import (
	"errors"
	"regexp"
	"strings"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

// Name of a domain that can be registered, such as example.com.cn.
type Name struct {
	Domain string `json:"domain"` // as written, 例子.中国
	ASCII  string `json:"ascii"`  // xn--fsqu00a.xn--fiqs8s
	Label  string `json:"label"`  // 例子
	Suffix string `json:"suffix"` // 中国
}

var profile = idna.New(idna.MapForLookup(), idna.StrictDomainName(true), idna.VerifyDNSLength(true), idna.Transitional(false), idna.BidiRule())

var scheme = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://`)

// host takes the host name out of what the user typed or pasted.
func host(text string) string {
	t := scheme.ReplaceAllString(strings.TrimSpace(text), "")
	if i := strings.IndexAny(t, "/?#"); i >= 0 {
		t = t[:i]
	}
	if i := strings.LastIndex(t, "@"); i >= 0 {
		t = t[i+1:]
	}
	if i := strings.LastIndex(t, ":"); i >= 0 {
		t = t[:i]
	}
	return strings.Trim(strings.NewReplacer("。", ".", "．", ".").Replace(t), ".")
}

func clean(text string) (string, error) {
	ascii, err := profile.ToASCII(host(text))
	if err != nil || ascii == "" || len(ascii) > 253 {
		return "", errors.New("域名无效：" + clip(strings.TrimSpace(text), 60))
	}
	return ascii, nil
}

// registry is the suffix under which a name is registered. Suffixes that
// belong to a company (github.io) are domains themselves.
func registry(ascii string) (string, bool) {
	for {
		s, icann := publicsuffix.PublicSuffix(ascii)
		if icann {
			return s, true
		}
		if !strings.Contains(s, ".") {
			return s, false
		}
		ascii = s[strings.Index(s, ".")+1:]
	}
}

func parseName(text string) (Name, error) {
	ascii, err := clean(text)
	if err != nil {
		return Name{}, err
	}
	suffix, known := registry(ascii)
	if !known {
		return Name{}, errors.New("没有这个后缀：" + clip(host(text), 60))
	}
	if ascii == suffix {
		return Name{}, errors.New("请在后缀前写上名字：" + clip(host(text), 60))
	}
	rest := strings.TrimSuffix(ascii, "."+suffix)
	label := rest[strings.LastIndex(rest, ".")+1:]
	n := Name{ASCII: label + "." + suffix}
	n.Domain, _ = idna.ToUnicode(n.ASCII)
	n.Label, _ = idna.ToUnicode(label)
	n.Suffix, _ = idna.ToUnicode(suffix)
	return n, nil
}

// parseSuffix checks a suffix the user adds.
func parseSuffix(text string) (string, error) {
	ascii, err := clean(text)
	if err == nil {
		if s, known := registry("a." + ascii); known && s == ascii {
			u, _ := idna.ToUnicode(ascii)
			return u, nil
		}
	}
	return "", errors.New("没有这个后缀：" + clip(strings.TrimSpace(text), 40))
}

const maxNames = 200

// expand turns the input into the domains to look up.
func expand(text string, suffixes []string) ([]Name, error) {
	words := strings.FieldsFunc(text, func(c rune) bool { return strings.ContainsRune(" \t\r\n,，、;；　", c) })
	if len(words) == 0 {
		return nil, errors.New("请输入名字或域名")
	}
	list, seen := []Name{}, map[string]bool{}
	add := func(t string) error {
		n, err := parseName(t)
		if err != nil {
			return err
		}
		if !seen[n.ASCII] {
			if len(list) == maxNames {
				return errors.New("一次最多查 200 个域名")
			}
			seen[n.ASCII] = true
			list = append(list, n)
		}
		return nil
	}
	for _, w := range words {
		label := host(w)
		if strings.Contains(label, ".") {
			if err := add(w); err != nil {
				return nil, err
			}
			if len(words) > 1 {
				continue
			}
			label = list[0].Label // the same name elsewhere
		}
		for _, s := range suffixes {
			if err := add(label + "." + s); err != nil {
				return nil, err
			}
		}
	}
	if len(list) == 0 {
		return nil, errors.New("请先选择后缀")
	}
	return list, nil
}

// clip shortens s to n characters.
func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}
