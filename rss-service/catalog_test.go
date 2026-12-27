package main

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode"
)

// TestCatalog makes ../rss/catalog.js from ../rss/catalog.txt: it reads
// every feed and leaves out those that do not answer or have been silent
// for a year. Run it before publishing a new version of the plugin:
//
//	CATALOG=1 go test -run TestCatalog -v .
//
// A line of the list is name|address|description, with |* for the first
// recommendations; # begins a category.
func TestCatalog(t *testing.T) {
	if os.Getenv("CATALOG") == "" {
		t.Skip()
	}
	b, err := os.ReadFile("../rss/catalog.txt")
	if err != nil {
		t.Fatal(err)
	}
	type feed struct {
		group, name, url, about string
		first                   bool
		peek                    *Peek
		err                     error
	}
	list := []*feed{}
	group := ""
	seen := map[string]bool{}
	for line := range strings.Lines(string(b)) {
		line = strings.TrimSpace(line)
		if name, ok := strings.CutPrefix(line, "# "); ok {
			group = name
			continue
		}
		if line == "" {
			continue
		}
		p := strings.Split(line, "|")
		if len(p) < 3 || seen[p[1]] {
			t.Fatal("wrong or twice: " + line)
		}
		seen[p[1]] = true
		list = append(list, &feed{group: group, name: p[0], url: p[1], about: p[2], first: len(p) > 3})
	}
	f := &fetcher{newClient(false), newClient(true)}
	var wait sync.WaitGroup
	slots := make(chan struct{}, 24)
	for _, x := range list {
		wait.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			for range 2 {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				x.peek, x.err = f.Peek(ctx, x.url, false)
				cancel()
				if x.err == nil {
					return
				}
			}
		})
	}
	wait.Wait()
	out, good := []any{}, 0
	at := ""
	for _, x := range list {
		if x.err == nil && x.peek.latest > 0 && now()-x.peek.latest > 365*24*60*60*1000 {
			x.err = fmt.Errorf("silent since %s", time.UnixMilli(x.peek.latest).Format("2006-01-02"))
		}
		if x.err == nil && len(x.peek.Items) == 0 {
			x.err = fmt.Errorf("empty")
		}
		if x.err != nil {
			t.Logf("left out %s %s: %v", x.name, x.url, x.err)
			continue
		}
		if x.group != at {
			at = x.group
			out = append(out, at)
		}
		text := ""
		for _, i := range x.peek.Items {
			text += i.Title
		}
		foreign := 1
		if n := strings.IndexFunc(text, func(r rune) bool { return unicode.Is(unicode.Han, r) }); n >= 0 {
			foreign = 0
		}
		flags := foreign
		if x.peek.Full {
			flags |= 2
		}
		if x.first {
			flags |= 4
		}
		out = append(out, []any{x.name, x.url, x.about, math.Round(x.peek.PerWeek*10) / 10, flags})
		good++
	}
	js := &strings.Builder{}
	js.WriteString("// 由 ../rss-service/catalog_test.go 从 catalog.txt 生成，不要手改。\n// 分类名，后面是它的订阅源：[名称, 地址, 介绍, 每周篇数, 1 外文 | 2 全文 | 4 精选]\nconst CATALOG = [\n")
	for _, x := range out {
		b := &strings.Builder{}
		e := json.NewEncoder(b)
		e.SetEscapeHTML(false)
		e.Encode(x)
		js.WriteString("  " + strings.TrimSpace(b.String()) + ",\n")
	}
	js.WriteString("];\n")
	t.Logf("%d of %d", good, len(list))
	if err := os.WriteFile(cmp.Or(os.Getenv("OUT"), "../rss/catalog.js"), []byte(js.String()), 0644); err != nil {
		t.Fatal(err)
	}
}
