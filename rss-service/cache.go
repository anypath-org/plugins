package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const (
	refreshEvery = 30 * time.Minute
	keepWarm     = 7 * 24 * time.Hour // refreshed in the background after someone asked
	keepFile     = 30 * 24 * time.Hour
	maxFeeds     = 600
	askedFine    = time.Hour // how exactly the file records the last question
)

// entry is one feed as last fetched. Items are kept with their content on
// the disk only.
type entry struct {
	URL      string `json:"url"`
	Title    string `json:"title"`
	Site     string `json:"site"`
	ETag     string `json:"etag,omitempty"`
	Modified string `json:"modified,omitempty"`
	At       int64  `json:"at"`    // last success
	Tried    int64  `json:"tried"` // last attempt
	Asked    int64  `json:"asked"` // last wanted by a view
	Rev      int64  `json:"rev"`   // changes with the items
	Error    string `json:"error,omitempty"`
	LAN      bool   `json:"lan,omitempty"` // this computer's own view uses it
	Items    []Item `json:"items"`

	busy bool
}

type Cache struct {
	dir   string
	fetch *fetcher
	slots chan struct{}

	mu    sync.Mutex
	feeds map[string]*entry
}

func NewCache(data string) *Cache {
	c := &Cache{dir: filepath.Join(data, "feeds"), fetch: &fetcher{newClient(false), newClient(true)}, slots: make(chan struct{}, 6), feeds: map[string]*entry{}}
	list, _ := os.ReadDir(c.dir)
	for _, f := range list {
		if filepath.Ext(f.Name()) != ".json" {
			continue
		}
		// A damaged file only means fetching again.
		if e, err := c.read(filepath.Join(c.dir, f.Name())); err == nil && e.URL != "" && filepath.Base(c.file(e.URL)) == f.Name() {
			c.feeds[e.URL] = light(e)
		}
	}
	return c
}

func (c *Cache) file(address string) string {
	sum := sha256.Sum256([]byte(address))
	return filepath.Join(c.dir, hex.EncodeToString(sum[:16])+".json")
}

func (c *Cache) read(file string) (*entry, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	e := &entry{}
	return e, json.Unmarshal(b, e)
}

func (c *Cache) write(e *entry) error {
	b, err := json.Marshal(e)
	if err == nil {
		err = os.MkdirAll(c.dir, 0700)
	}
	file := c.file(e.URL)
	if err == nil {
		err = os.WriteFile(file+".tmp", b, 0600)
	}
	if err == nil {
		err = os.Rename(file+".tmp", file)
	}
	return err
}

func light(e *entry) *entry {
	l := *e
	l.Items = slices.Clone(e.Items)
	for i := range l.Items {
		l.Items[i].HTML = ""
	}
	return &l
}

func now() int64 { return time.Now().UnixMilli() }

// want notes that a view shows the feed and fetches it when it is due.
func (c *Cache) want(address string, lan, force bool) (*entry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.feeds[address]
	if e == nil {
		if len(c.feeds) >= maxFeeds {
			return nil, errors.New("这台电脑上的订阅太多")
		}
		e = &entry{URL: address}
		c.feeds[address] = e
	}
	if lan && !e.LAN {
		// What another device was refused is fetched at once.
		e.LAN, e.Tried = true, 0
	}
	e.Asked = now()
	due := refreshEvery
	if force {
		due = 20 * time.Second
	}
	if !e.busy && time.Since(time.UnixMilli(e.Tried)) >= due {
		e.busy = true
		go c.refresh(e)
	}
	copied := *e
	return &copied, nil
}

func (c *Cache) refresh(e *entry) {
	c.slots <- struct{}{}
	defer func() { <-c.slots }()
	c.mu.Lock()
	address, etag, modified, lan, asked := e.URL, e.ETag, e.Modified, e.LAN, e.Asked
	c.mu.Unlock()
	old, err := c.read(c.file(address))
	if err != nil {
		old, etag, modified = &entry{}, "", ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	p, err := c.fetch.get(ctx, address, etag, modified, lan)
	var feed *Feed
	if err == nil && !p.unchanged {
		if feed, err = Parse(p.body, p.kind, p.address); err != nil {
			err = errors.New("内容不再是订阅源")
		}
	}
	next := *old
	next.URL, next.LAN, next.Asked, next.Tried, next.Error = address, lan, asked, now(), ""
	if err != nil {
		next.Error = err.Error()
	} else {
		next.At = next.Tried
		if feed != nil {
			next.ETag, next.Modified, next.Title, next.Site = p.etag, p.modified, feed.Title, feed.Site
			var changed bool
			if next.Items, changed = merge(old.Items, feed.Items, next.Tried); changed || next.Rev == 0 {
				next.Rev = next.Tried
			}
		}
	}
	if next.Items == nil {
		next.Items = []Item{}
	}
	if err := c.write(&next); err != nil {
		next.Error = "无法保存：" + err.Error()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	l := light(&next)
	l.Asked, l.LAN = max(e.Asked, l.Asked), e.LAN
	if e.LAN && !lan { // allowed meanwhile
		l.Tried = 0
	}
	*e = *l
}

// merge puts the fetched items in front of older ones the feed dropped.
func merge(old, fetched []Item, at int64) ([]Item, bool) {
	known := map[string]Item{}
	for _, i := range old {
		known[i.ID] = i
	}
	out := []Item{}
	changed := false
	for _, i := range fetched {
		o, had := known[i.ID]
		delete(known, i.ID)
		if i.Undated {
			i.Time = at
			if had {
				i.Time = o.Time
			}
		} else if i.Time > at {
			// A time in the future would stay on top and unread.
			i.Time = at
			if had && o.Time < at {
				i.Time = o.Time
			}
		}
		changed = changed || !had || o != i
		out = append(out, i)
	}
	for _, i := range old {
		if _, left := known[i.ID]; left {
			out = append(out, i)
		}
	}
	slices.SortStableFunc(out, func(a, b Item) int {
		switch {
		case a.Time > b.Time:
			return -1
		case a.Time < b.Time:
			return 1
		}
		return 0
	})
	if len(out) > maxItems {
		out = out[:maxItems]
	}
	return out, changed
}

// Item returns the content of an item and the address its links refer to.
func (c *Cache) Item(address, id string) (string, string, error) {
	e, err := c.read(c.file(address))
	if err == nil {
		for _, i := range e.Items {
			if i.ID == id {
				base := i.Link
				if _, err := url.Parse(base); base == "" || err != nil {
					base = address
				}
				return i.HTML, base, nil
			}
		}
	}
	return "", "", errors.New("文章已经不在订阅源里，请看原文")
}

// sweep refreshes what is due and forgets what nobody wants.
func (c *Cache) sweep() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for address, e := range c.feeds {
		idle := time.Since(time.UnixMilli(e.Asked))
		switch {
		case e.busy:
		case idle > keepFile:
			delete(c.feeds, address)
			os.Remove(c.file(address))
		case idle < keepWarm && time.Since(time.UnixMilli(e.Tried)) >= refreshEvery:
			e.busy = true
			go c.refresh(e)
		}
	}
}

func (c *Cache) Run() {
	for {
		time.Sleep(time.Minute)
		c.sweep()
	}
}
