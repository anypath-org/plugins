package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

//go:embed rdap.json
var rdapList []byte

// rdapServers by top-level domain; see rdap.mjs.
var rdapServers = func() map[string]string {
	var list map[string][]string
	if err := json.Unmarshal(rdapList, &list); err != nil {
		panic(err)
	}
	m := map[string]string{}
	for url, names := range list {
		for _, n := range names {
			m[n] = strings.TrimSuffix(url, "/") + "/domain/"
		}
	}
	return m
}()

// queue lets few requests at a time through to one server.
type queue struct {
	slots chan struct{}
	gap   time.Duration
}

func (q *queue) enter(ctx context.Context) (leave func(), err error) {
	select {
	case q.slots <- struct{}{}:
		return func() {
			// The next one waits; this one's answer does not.
			time.AfterFunc(q.gap, func() { <-q.slots })
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// CNNIC cuts off connections made at once or without a pause.
var whoisGap = 500 * time.Millisecond

func gap(server string) time.Duration {
	if server == "whois.hkirc.hk" {
		return 6 * whoisGap
	}
	return whoisGap
}

// whoisServers that are often needed, as named by IANA; it is asked for others.
var whoisServers = map[string]string{
	"cn": "whois.cnnic.cn", "xn--fiqs8s": "whois.cnnic.cn", "xn--fiqz9s": "whois.cnnic.cn",
	"co": "whois.registry.co", "de": "whois.denic.de", "eu": "whois.eu", "gg": "whois.gg", "hk": "whois.hkirc.hk",
	"jp": "whois.jprs.jp", "la": "whois.nic.la", "so": "whois.nic.so", "us": "whois.nic.us",
}

type lookup struct {
	http *http.Client
	dial func(ctx context.Context, server string) (net.Conn, error)

	mu     sync.Mutex
	queues map[string]*queue
	whois  map[string]string // WHOIS servers by top-level domain
}

func newLookup(client *http.Client) *lookup {
	return &lookup{http: client, dial: dialWhois, queues: map[string]*queue{},
		whois: maps.Clone(whoisServers)}
}

// dialWhois is replaced in tests.
var dialWhois = func(ctx context.Context, server string) (net.Conn, error) {
	return (&net.Dialer{Timeout: 8 * time.Second}).DialContext(ctx, "tcp", net.JoinHostPort(server, "43"))
}

func (l *lookup) queue(name string, n int, gap time.Duration) *queue {
	l.mu.Lock()
	defer l.mu.Unlock()
	q := l.queues[name]
	if q == nil {
		q = &queue{make(chan struct{}, n), gap}
		l.queues[name] = q
	}
	return q
}

func (l *lookup) check(ctx context.Context, n Name) Result {
	top := n.ASCII[strings.LastIndex(n.ASCII, ".")+1:]
	var r Result
	done := false
	if base := rdapServers[top]; base != "" {
		c, cancel := context.WithTimeout(ctx, 12*time.Second)
		r, done = l.rdap(c, base, n.ASCII)
		cancel()
	}
	if !done && ctx.Err() == nil {
		if w := l.askWhois(ctx, top, n.ASCII); w.Status != Unknown || r.Error == "" {
			r = w
		}
	}
	r.At = time.Now().UnixMilli()
	return r
}

type rdapDomain struct {
	Class  string   `json:"objectClassName"`
	Name   string   `json:"ldhName"`
	Status []string `json:"status"`
	Events []struct {
		Action string `json:"eventAction"`
		Date   string `json:"eventDate"`
	} `json:"events"`
	Entities []struct {
		Roles []string          `json:"roles"`
		VCard []json.RawMessage `json:"vcardArray"`
	} `json:"entities"`
}

// rdap reports whether the registry gave a clear answer.
func (l *lookup) rdap(ctx context.Context, base, ascii string) (Result, bool) {
	bad := func(t string) (Result, bool) { return Result{Status: Unknown, Error: t}, false }
	leave, err := l.queue(base, 4, 0).enter(ctx)
	if err != nil {
		return bad("注册局没有及时回答")
	}
	defer leave()
	req, err := http.NewRequestWithContext(ctx, "GET", base+ascii, nil)
	if err != nil {
		return bad("域名无效")
	}
	req.Header.Set("Accept", "application/rdap+json, application/json")
	resp, err := l.http.Do(req)
	if err != nil {
		return bad("连不上注册局")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	// A gateway or a proxy answers 404 as well, with a page.
	fromRegistry := strings.Contains(resp.Header.Get("Content-Type"), "json")
	switch {
	case resp.StatusCode == 404 && fromRegistry:
		return Result{Status: Free}, true
	case resp.StatusCode == 429:
		return bad("查询太频繁，请稍后再试")
	case resp.StatusCode != 200 || !fromRegistry || err != nil:
		return bad("注册局没有给出结果")
	}
	var d rdapDomain
	if json.Unmarshal(body, &d) != nil || d.Class != "domain" || !strings.EqualFold(strings.TrimSuffix(d.Name, "."), ascii) {
		return bad("注册局的回答认不出")
	}
	r := Result{Status: Taken, States: d.Status}
	for _, e := range d.Events {
		t, err := time.Parse(time.RFC3339, e.Date)
		if err != nil {
			continue
		}
		switch e.Action {
		case "registration":
			r.Created = t.Local().Format(time.DateOnly)
		case "expiration":
			r.Expires = t.Local().Format(time.DateOnly)
		}
	}
	for _, e := range d.Entities {
		if in(e.Roles, "registrar") && len(e.VCard) == 2 {
			var props [][]any
			json.Unmarshal(e.VCard[1], &props)
			for _, p := range props {
				if len(p) == 4 && p[0] == "fn" {
					if s, ok := p[3].(string); ok {
						r.Registrar = clip(s, 100)
					}
				}
			}
		}
	}
	return r, true
}

var referral = regexp.MustCompile(`(?im)^whois:[ \t]*([a-z0-9.-]+)[ \t]*$`)

func (l *lookup) askWhois(ctx context.Context, top, ascii string) Result {
	l.mu.Lock()
	server := l.whois[top]
	l.mu.Unlock()
	if server == "" {
		text, err := l.ask(ctx, iana, top)
		if err != nil {
			return Result{Status: Unknown, Error: "连不上查询服务"}
		}
		m := referral.FindStringSubmatch(strings.ReplaceAll(text, "\r", ""))
		if m == nil {
			return Result{Status: Unknown, Error: "这个后缀的注册局不提供查询"}
		}
		server = strings.ToLower(m[1])
		l.mu.Lock()
		l.whois[top] = server
		l.mu.Unlock()
	}
	text, err := l.ask(ctx, server, ascii)
	if err != nil {
		return Result{Status: Unknown, Error: "连不上注册局"}
	}
	return parseWhois(text)
}

// ask sends one question, again if the server hangs up without an answer.
func (l *lookup) ask(ctx context.Context, server, question string) (text string, err error) {
	for try := range 3 {
		if try > 0 {
			select {
			case <-time.After(gap(server) * time.Duration(try)):
			case <-ctx.Done():
				return "", ctx.Err()
			}
		}
		var part string
		if part, err = l.once(ctx, server, question); err == nil {
			return part, nil
		}
		if part != "" {
			text = part
		}
		if ctx.Err() != nil || errors.Is(err, errDial) {
			break
		}
	}
	// Some servers never end the connection properly.
	if text != "" {
		return text, nil
	}
	return "", err
}

// What .hk says when asked too often.
var busyAnswer = regexp.MustCompile(`^CMM\d+$`)

const iana = "whois.iana.org"

var errDial = errors.New("no connection")

func (l *lookup) once(ctx context.Context, server, question string) (string, error) {
	q := l.queue(server, 1, gap(server))
	if server == iana {
		q = l.queue(server, 4, 0)
	}
	leave, err := q.enter(ctx)
	if err != nil {
		return "", err
	}
	defer leave()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	c, err := l.dial(ctx, server)
	if err != nil {
		return "", errDial
	}
	defer c.Close()
	deadline, _ := ctx.Deadline()
	c.SetDeadline(deadline)
	if server == "whois.jprs.jp" {
		question += "/e" // in English, else it is ISO-2022-JP
	}
	if _, err := io.WriteString(c, question+"\r\n"); err != nil {
		return "", err
	}
	b, err := io.ReadAll(io.LimitReader(c, 256<<10))
	text := strings.TrimSpace(strings.ToValidUTF8(string(b), "?"))
	if err == nil && text == "" {
		err = errors.New("empty")
	}
	if err == nil && busyAnswer.MatchString(text) {
		return "", errors.New("busy")
	}
	return text, err
}
