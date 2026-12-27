package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// point is where a measurement goes.
type point struct {
	down, up, ping string
	lanes          int
	piece          int64 // of one upload request
	most           int64 // traffic per direction
	proxy          bool
}

const (
	mostUsed = 200 << 20 // enough for an exact result on most lines
	mostAll  = 4 << 30   // what the user allows with "不限"
	enough   = 20 << 20
	apple    = "https://mensura.cdn-apple.com/api/v1/gm/"
	flare    = "https://speed.cloudflare.com/"
)

// speedPoint: Apple's service, made for networkQuality of macOS, has servers
// in the networks of China and long downloads. Cloudflare's has none there,
// so it shows the way abroad; it rations programs that are not its own page,
// and requests of 1 MB stay within the limits.
func speedPoint(name, own string, all bool) (point, error) {
	most := int64(mostUsed)
	if all {
		most = mostAll
	}
	switch name {
	case "cn":
		return point{down: apple + "large", up: apple + "slurp", ping: apple + "small", lanes: 6, piece: 16 << 20, most: most}, nil
	case "world", "proxy":
		return point{down: flare + "__down?bytes=1000000", up: flare + "__up", ping: flare + "cdn-cgi/trace", lanes: 12, piece: 1 << 20, most: mostUsed, proxy: name == "proxy"}, nil
	case "own":
		if own != "" {
			return point{down: own, lanes: 6, most: most}, nil
		}
	}
	return point{}, errors.New("请求无效")
}

// Changed in tests.
var (
	speedTime  = 8 * time.Second // each direction
	speedWarm  = 1500 * time.Millisecond
	speedQuiet = 6 * time.Second // the view stopped asking
)

type speed struct {
	point
	time, warmUp time.Duration
	cancel       context.CancelFunc
	bytes        atomic.Int64 // moved in the current direction
	asked        atomic.Int64 // when the view last asked

	mu  sync.Mutex
	out SpeedState
	// The current direction: when it began and what was moved at the end
	// of the warm-up.
	began, warm time.Time
	before      int64
}

type SpeedState struct {
	Step     string  `json:"step"` // ping, down, up, done
	Down     float64 `json:"down"` // Mbit/s
	Up       float64 `json:"up"`
	Ping     float64 `json:"ping"`     // ms, of an answer on an idle line
	DownPing float64 `json:"downPing"` // while downloading
	UpPing   float64 `json:"upPing"`
	IP       string  `json:"ip"`    // of the point, on the direct route
	Where    string  `json:"where"` // the point, when known
	NoUp     bool    `json:"noUp"`  // the user's own address only downloads
	Part     float64 `json:"part"`  // progress 0–1
	Used     int64   `json:"used"`
	Error    string  `json:"error,omitempty"`
}

func startSpeed(at point) *speed {
	ctx, cancel := context.WithCancel(context.Background())
	s := &speed{point: at, cancel: cancel, time: speedTime, warmUp: speedWarm}
	quiet := speedQuiet
	s.out.Step = "ping"
	s.out.NoUp = at.up == ""
	s.asked.Store(time.Now().UnixNano())
	go func() {
		defer cancel()
		// Stop using traffic when the view is gone.
		go func() {
			for ctx.Err() == nil {
				time.Sleep(200 * time.Millisecond)
				if time.Since(time.Unix(0, s.asked.Load())) > quiet {
					cancel()
				}
			}
		}()
		err := s.run(ctx)
		s.mu.Lock()
		s.out.Step = "done"
		if ctx.Err() != nil {
			s.out.Error = "已停止"
		} else if err != nil {
			s.out.Error = err.Error()
		}
		s.mu.Unlock()
	}()
	return s
}

func (s *speed) run(ctx context.Context) error {
	if s.ping != "" {
		if err := s.idle(ctx); err != nil {
			return err
		}
	}
	s.step("down")
	if err := s.direction(ctx, s.download, &s.out.DownPing); err != nil || s.up == "" {
		return err
	}
	s.step("up")
	return s.direction(ctx, s.upload, &s.out.UpPing)
}

func (s *speed) step(name string) {
	s.mu.Lock()
	s.out.Step = name
	s.mu.Unlock()
}

// lane is a client that keeps its connections.
func (s *speed) lane() *http.Client {
	c := client(s.proxy)
	c.CheckRedirect = nil
	if tr, ok := c.Transport.(*http.Transport); ok {
		tr.DisableKeepAlives = false
	}
	return c
}

// pong is the time of one small answer.
func (s *speed) pong(ctx context.Context, c *http.Client) (float64, *http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	start := time.Now()
	resp, err := get(ctx, c, s.ping)
	if err != nil {
		return 0, nil, err
	}
	took := time.Since(start).Seconds() * 1000
	io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	resp.Body.Close()
	return took, resp, nil
}

func middle(list []float64) float64 {
	if len(list) == 0 {
		return 0
	}
	slices.Sort(list)
	return list[len(list)/2]
}

// idle measures the latency before anything else uses the line, and finds
// out where the point is.
func (s *speed) idle(ctx context.Context) error {
	c := s.lane()
	defer c.CloseIdleConnections()
	ip := ""
	traced := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(i httptrace.GotConnInfo) {
		if a, err := netip.ParseAddrPort(i.Conn.RemoteAddr().String()); err == nil {
			ip = a.Addr().Unmap().String()
		}
	}})
	// The first answer includes connecting.
	_, resp, err := s.pong(traced, c)
	if err != nil {
		return errors.New("测速点" + reason(err))
	}
	if resp.StatusCode != 200 {
		return errBusy
	}
	where := make(chan string, 1)
	go func() {
		if _, colo, ok := strings.Cut(resp.Header.Get("CF-RAY"), "-"); ok {
			where <- "Cloudflare " + cmp.Or(colos[colo], colo)
		} else if s.proxy || ip == "" {
			where <- ""
		} else {
			where <- whereIs(ctx, ip)
		}
	}()
	list := []float64{}
	for len(list) < 7 && ctx.Err() == nil {
		ms, _, err := s.pong(ctx, c)
		if err != nil {
			break
		}
		list = append(list, ms)
	}
	place := <-where // at most 3 seconds, and the line is still idle
	s.mu.Lock()
	defer s.mu.Unlock()
	s.out.Ping, s.out.Where = middle(list), place
	if !s.proxy {
		s.out.IP = ip
	}
	return nil
}

// whereIs names place and network of a server's address, as "天津市 联通".
// Replaced in tests.
var whereIs = func(ctx context.Context, ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil || virtual.Contains(a) {
		return ""
	}
	if owned.Contains(a) {
		return "Apple 自己的节点"
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	resp, err := get(ctx, client(false), "https://whois.pconline.com.cn/ipJson.jsp?json=true&ip="+ip)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	return placeOf(io.LimitReader(resp.Body, 16<<10))
}

func placeOf(body io.Reader) string {
	var r struct {
		Addr string `json:"addr"`
	}
	if json.NewDecoder(simplifiedchinese.GBK.NewDecoder().Reader(body)).Decode(&r) != nil || len(r.Addr) > 100 {
		return ""
	}
	return strings.TrimSpace(r.Addr)
}

// Proxy software that takes over the whole computer answers names with
// these addresses; then "direct" is not.
var virtual = netip.MustParsePrefix("198.18.0.0/15")

// Apple's own servers, everywhere; the register only says United States.
var owned = netip.MustParsePrefix("17.0.0.0/8")

// The Cloudflare sites usual from China; others show their code.
var colos = map[string]string{"HKG": "香港", "TPE": "台北", "SIN": "新加坡", "NRT": "东京", "KIX": "大阪", "ICN": "首尔", "LAX": "洛杉矶", "SJC": "圣何塞", "SEA": "西雅图", "FRA": "法兰克福", "LHR": "伦敦", "AMS": "阿姆斯特丹", "CDG": "巴黎", "BKK": "曼谷", "KUL": "吉隆坡", "MNL": "马尼拉", "SGN": "胡志明市", "SYD": "悉尼", "EWR": "纽瓦克", "ORD": "芝加哥", "DFW": "达拉斯", "IAD": "阿什本"}

var errBusy = errors.New("测速点拒绝了请求，过一会儿再试")

func (s *speed) begin() {
	s.mu.Lock()
	s.bytes.Store(0)
	s.began, s.warm, s.before = time.Now(), time.Time{}, 0
	s.mu.Unlock()
}

// measure updates the speed of the current direction. Must hold s.mu.
func (s *speed) measure() {
	n, now := s.bytes.Load(), time.Now()
	if s.warm.IsZero() && now.Sub(s.began) >= s.warmUp {
		s.warm, s.before = now, n
	}
	from, since := s.before, s.warm
	if since.IsZero() || now.Sub(since) < 300*time.Millisecond {
		from, since = 0, s.began
	}
	v := 0.0
	if d := now.Sub(since).Seconds(); d > 0 {
		v = float64(n-from) * 8 / 1e6 / d
	}
	if s.out.Step == "up" {
		s.out.Up = v
	} else {
		s.out.Down = v
	}
	s.out.Part = min(1, max(now.Sub(s.began).Seconds()/s.time.Seconds(), float64(n)/float64(s.most)))
}

// direction runs the connections until the time is over, and measures the
// latency next to them once they are up to speed.
func (s *speed) direction(ctx context.Context, move func(context.Context, *http.Client) error, latency *float64) error {
	s.begin()
	ctx, cancel := context.WithTimeout(ctx, s.time)
	defer cancel()
	pongs := make(chan float64, 1)
	go func() {
		early, list := []float64{}, []float64{}
		defer func() {
			// A fast line is done before the warm-up is; the first answer
			// includes connecting.
			if len(list) == 0 && len(early) > 1 {
				list = early[1:]
			}
			pongs <- middle(list)
		}()
		if s.ping == "" {
			return
		}
		c := s.lane()
		defer c.CloseIdleConnections()
		start := time.Now()
		for ctx.Err() == nil {
			ms, _, err := s.pong(ctx, c)
			if err == nil && time.Since(start) > s.warmUp {
				list = append(list, ms)
			} else if err == nil {
				early = append(early, ms)
			}
			select {
			case <-ctx.Done():
			case <-time.After(150 * time.Millisecond):
			}
		}
	}()
	errs := make(chan error, s.lanes)
	for range s.lanes {
		go func() {
			c := s.lane()
			defer c.CloseIdleConnections()
			for ctx.Err() == nil {
				if err := move(ctx, c); err != nil && ctx.Err() == nil {
					errs <- err
					return
				}
			}
			errs <- nil
		}()
	}
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	left, failed := s.lanes, 0
	var last error
	for left > 0 {
		select {
		case err := <-errs:
			left--
			if err != nil {
				failed++
				last = err
			}
		case <-tick.C:
			if ctx.Err() == nil {
				s.mu.Lock()
				s.measure()
				s.mu.Unlock()
				if s.bytes.Load() >= s.most {
					cancel()
				}
			}
		}
	}
	cancel()
	ms := <-pongs
	s.mu.Lock()
	n := s.bytes.Load()
	*latency = ms
	s.out.Used += n
	s.bytes.Store(0)
	s.mu.Unlock()
	// A refusal after a good part leaves a usable result.
	if failed == s.lanes && n < enough {
		return last
	}
	return nil
}

func (s *speed) download(ctx context.Context, c *http.Client) error {
	resp, err := get(ctx, c, s.down)
	if err != nil {
		return errors.New(reason(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errBusy
	}
	n, err := io.Copy(counter{&s.bytes}, resp.Body)
	if err != nil {
		return errors.New(reason(err))
	}
	if n < 100_000 {
		return errors.New("这个地址的文件太小，测不准")
	}
	return nil
}

func (s *speed) upload(ctx context.Context, c *http.Client) error {
	req, err := http.NewRequestWithContext(ctx, "POST", s.up, io.LimitReader(&source{n: &s.bytes}, s.piece))
	if err != nil {
		return err
	}
	req.ContentLength = s.piece
	req.Header.Set("User-Agent", agent)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := c.Do(req)
	if err != nil {
		return errors.New(reason(err))
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != 200 {
		return errBusy
	}
	return nil
}

func (s *speed) state() SpeedState {
	s.asked.Store(time.Now().UnixNano())
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.out
	out.Used += s.bytes.Load()
	return out
}

type counter struct{ n *atomic.Int64 }

func (c counter) Write(b []byte) (int, error) {
	c.n.Add(int64(len(b)))
	return len(b), nil
}

type source struct{ n *atomic.Int64 }

func (z *source) Read(b []byte) (int, error) {
	z.n.Add(int64(len(b)))
	return len(b), nil
}
