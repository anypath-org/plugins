package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
)

// Peek is a look at a feed nobody has subscribed to; nothing is kept.
type Peek struct {
	Title   string  `json:"title"`
	Site    string  `json:"site"`
	Items   []Item  `json:"items"`
	PerWeek float64 `json:"perWeek"` // 0 when the feed gives no times
	Full    bool    `json:"full"`    // has whole articles, not only the first lines
	latest  int64
}

const fullText = 600 // characters

func (f *fetcher) Peek(ctx context.Context, address string, lan bool) (*Peek, error) {
	clean, err := webAddress(address)
	if err != nil {
		return nil, err
	}
	p, err := f.get(ctx, clean, "", "", lan)
	if err != nil {
		return nil, err
	}
	feed, err := Parse(p.body, p.kind, p.address)
	if err != nil {
		return nil, errors.New("内容不再是订阅源")
	}
	at := now()
	items, _ := merge(nil, feed.Items, at)
	out := &Peek{Title: feed.Title, Site: feed.Site, PerWeek: perWeek(items, at)}
	long := 0
	for _, i := range items {
		if textLength(i.HTML, fullText) >= fullText {
			long++
		}
		if !i.Undated {
			out.latest = max(out.latest, i.Time)
		}
	}
	out.Full = long*2 >= len(items) && long > 0
	out.Items = light(&entry{Items: items[:min(len(items), 10)]}).Items
	return out, nil
}

// perWeek is how often something new appeared, over the last 90 days or,
// for quiet feeds, the last year.
func perWeek(items []Item, at int64) float64 {
	const day = 24 * 60 * 60 * 1000
	for _, days := range []int64{90, 365} {
		n, first := 0, at
		for _, i := range items {
			if !i.Undated && at-i.Time <= days*day {
				n++
				first = min(first, i.Time)
			}
		}
		if n > 1 {
			// Short feeds only reach back some days.
			return float64(n) / max(float64(at-first)/day, 1) * 7
		}
	}
	return 0
}

// textLength counts the characters outside of tags, up to enough.
func textLength(text string, enough int) int {
	n := 0
	for z := html.NewTokenizer(strings.NewReader(text)); n < enough; {
		switch z.Next() {
		case html.ErrorToken:
			return n
		case html.TextToken:
			n += utf8.RuneCountInString(strings.TrimSpace(string(z.Text())))
		}
	}
	return n
}

// Offer is a feed found by Feedly.
type Offer struct {
	URL         string  `json:"url"`
	Title       string  `json:"title"`
	About       string  `json:"about"`
	Subscribers int     `json:"subscribers"`
	PerWeek     float64 `json:"perWeek"`
}

// Search asks Feedly, which has no published terms for this; the catalog in
// the view works without it. Only the words are sent.
func (f *fetcher) Search(ctx context.Context, words, locale string) ([]Offer, error) {
	words = strings.TrimSpace(words)
	if words == "" || len(words) > 200 {
		return nil, errors.New("请输入要找的内容")
	}
	if locale != "en" {
		locale = "zh"
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", "https://cloud.feedly.com/v3/search/feeds?count=20&locale="+locale+"&query="+url.QueryEscape(words), nil)
	req.Header.Set("User-Agent", agent)
	resp, err := f.inside.Do(req)
	if err != nil {
		return nil, errors.New("Feedly：" + explain(err).Error())
	}
	defer resp.Body.Close()
	var r struct {
		Results []struct {
			ID          string  `json:"feedId"`
			Title       string  `json:"title"`
			Description string  `json:"description"`
			Subscribers int     `json:"subscribers"`
			Velocity    float64 `json:"velocity"`
			Updated     int64   `json:"lastUpdated"`
		} `json:"results"`
	}
	if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&r) != nil {
		return nil, errors.New("Feedly 暂时不能搜索，过一会儿再试")
	}
	out := []Offer{}
	for _, x := range r.Results {
		at, err := webAddress(strings.TrimPrefix(x.ID, "feed/"))
		stale := x.Updated > 0 && now()-x.Updated > 365*24*60*60*1000
		if err != nil || stale || x.Title == "" {
			continue
		}
		out = append(out, Offer{at, cut(x.Title, 100), cut(x.Description, 200), x.Subscribers, x.Velocity})
	}
	return out, nil
}
