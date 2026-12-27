package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// Larger pieces are rationed for programs that are not Cloudflare's own
	// page; a few connections asking for 1 MB each stay within the limits.
	speedDown = "https://speed.cloudflare.com/__down?bytes=1000000"
	speedUp   = "https://speed.cloudflare.com/__up"
	piece     = 1 << 20 // of one upload request
	lanes     = 6
	// Fast lines are measured well before the time is over; more would
	// only use up traffic.
	most   = 200 << 20
	enough = 20 << 20
)

// Changed in tests.
var (
	speedTime  = 8 * time.Second // each direction
	speedWarm  = 1500 * time.Millisecond
	speedQuiet = 6 * time.Second // the view stopped asking
)

type speed struct {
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
	Step  string  `json:"step"` // down, up, done
	Down  float64 `json:"down"` // Mbit/s
	Up    float64 `json:"up"`
	NoUp  bool    `json:"noUp"` // the user's own address only downloads
	Part  float64 `json:"part"` // progress 0–1
	Used  int64   `json:"used"`
	Error string  `json:"error,omitempty"`
}

func startSpeed(proxy bool, own string) *speed {
	ctx, cancel := context.WithCancel(context.Background())
	s := &speed{cancel: cancel, time: speedTime, warmUp: speedWarm}
	quiet := speedQuiet
	s.out.Step = "down"
	s.out.NoUp = own != ""
	s.asked.Store(time.Now().UnixNano())
	s.begin()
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
		down := speedDown
		if own != "" {
			down = own
		}
		err := s.direction(ctx, proxy, func(ctx context.Context, c *http.Client) error { return s.download(ctx, c, down) })
		if err == nil && own == "" {
			s.mu.Lock()
			s.out.Step = "up"
			s.mu.Unlock()
			err = s.direction(ctx, proxy, s.upload)
		}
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
	s.out.Part = min(1, max(now.Sub(s.began).Seconds()/s.time.Seconds(), float64(n)/most))
}

// direction runs the connections until the time is over.
func (s *speed) direction(ctx context.Context, proxy bool, move func(context.Context, *http.Client) error) error {
	s.begin()
	ctx, cancel := context.WithTimeout(ctx, s.time)
	defer cancel()
	errs := make(chan error, lanes)
	for range lanes {
		go func() {
			c := client(proxy)
			c.CheckRedirect = nil
			if tr, ok := c.Transport.(*http.Transport); ok {
				tr.DisableKeepAlives = false
			}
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
	left, failed := lanes, 0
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
				if s.bytes.Load() >= most {
					cancel()
				}
			}
		}
	}
	s.mu.Lock()
	n := s.bytes.Load()
	s.out.Used += n
	s.bytes.Store(0)
	s.mu.Unlock()
	// A refusal after a good part leaves a usable result.
	if failed == lanes && n < enough {
		return last
	}
	return nil
}

func (s *speed) download(ctx context.Context, c *http.Client, address string) error {
	resp, err := get(ctx, c, address)
	if err != nil {
		return errors.New(reason(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New("测速服务拒绝了请求，过一会儿再试")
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
	req, err := http.NewRequestWithContext(ctx, "POST", speedUp, io.LimitReader(&source{n: &s.bytes}, piece))
	if err != nil {
		return err
	}
	req.ContentLength = piece
	req.Header.Set("User-Agent", agent)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := c.Do(req)
	if err != nil {
		return errors.New(reason(err))
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != 200 {
		return errors.New("测速服务拒绝了请求，过一会儿再试")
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
