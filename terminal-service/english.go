package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// The code holds the Chinese texts; en.json, written by ../language.mjs from
// the view's en.js, their English. What the program answers to the view stays
// Chinese: the view translates it. This file is the same in every program
// with a command line, notifications or texts of its own.
//
//go:embed en.json
var englishJSON []byte

type phrase struct {
	match *regexp.Regexp
	forms []string // one, or singular and plural
}

var phrases = sync.OnceValue(func() map[string]string {
	texts := map[string]string{}
	if err := json.Unmarshal(englishJSON, &texts); err != nil {
		panic(err)
	}
	return texts
})

var patterns = sync.OnceValue(func() []phrase {
	texts := phrases()
	keys := make([]string, 0, len(texts))
	for k := range texts {
		keys = append(keys, k)
	}
	// The longer text is the more specific one.
	sort.Slice(keys, func(i, j int) bool {
		if len(keys[i]) != len(keys[j]) {
			return len(keys[i]) > len(keys[j])
		}
		return keys[i] < keys[j]
	})
	hole := regexp.MustCompile(`\{(\d)\}`)
	var list []phrase
	for _, k := range keys {
		pattern := hole.ReplaceAllString(strings.NewReplacer(`\{`, "{", `\}`, "}").Replace(regexp.QuoteMeta(k)), "(?P<v$1>.*?)")
		forms := []string{texts[k]}
		if one, many, ok := strings.Cut(texts[k], "|"); ok && strings.Contains(one, "{") && !strings.Contains(many, "|") {
			forms = []string{one, many}
		}
		list = append(list, phrase{regexp.MustCompile("(?s)^" + pattern + "$"), forms})
	}
	return list
})

// The language of a command line is that of the device program; otherwise it
// is the interface's, which comes with every request of the view.
var speaksEnglish atomic.Bool

func init() { speaksEnglish.Store(os.Getenv("ANYPATH_LANGUAGE") == "en") }

func hear(r *http.Request) {
	if language := r.Header.Get("Accept-Language"); language != "" {
		speaksEnglish.Store(language == "en")
	}
}

// say translates a finished text of the program, values included.
func say(text string) string {
	if !speaksEnglish.Load() {
		return text
	}
	return english(text, 0)
}

// bilingual is a text in both languages, for a notification: the program does
// not know which one the interface has by then, the host picks.
type bilingual struct{ zh, en string }

func asIs(text string) bilingual { return bilingual{text, text} }

// said picks the interface's language, for what the program shows itself.
func (b bilingual) said() string {
	if speaksEnglish.Load() {
		return b.en
	}
	return b.zh
}

// both translates a format of the table; values are kept, unless they are
// bilingual themselves.
func both(format string, values ...any) bilingual {
	zh, en, holes := make([]any, len(values)), make([]string, len(values)), -1
	for i, v := range values {
		zh[i], en[i] = v, fmt.Sprint(v)
		if w, ok := v.(bilingual); ok {
			zh[i], en[i] = w.zh, w.en
		}
	}
	key := regexp.MustCompile(`%[a-z]`).ReplaceAllStringFunc(format, func(string) string {
		holes++
		return "{" + strconv.Itoa(holes) + "}"
	})
	text := phrases()[key]
	if text == "" {
		text = key
	}
	for i, v := range en {
		text = strings.ReplaceAll(text, "{"+strconv.Itoa(i)+"}", v)
	}
	return bilingual{fmt.Sprintf(format, zh...), text}
}

func english(text string, depth int) string {
	for _, p := range patterns() {
		m := p.match.FindStringSubmatch(text)
		if m == nil {
			continue
		}
		out := p.forms[0]
		if len(p.forms) == 2 && m[1] != "1" {
			out = p.forms[1]
		}
		for i, name := range p.match.SubexpNames() {
			if name != "" {
				value := m[i]
				if depth < 3 {
					value = english(value, depth+1)
				}
				out = strings.ReplaceAll(out, "{"+name[1:]+"}", value)
			}
		}
		return out
	}
	return text
}
