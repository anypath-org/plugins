package main

import (
	"context"
	"errors"
	"sync"
	"time"
)

// terminal is the system's side of a session.
type terminal interface {
	Read([]byte) (int, error)
	Write([]byte) (int, error)
	Resize(cols, rows int) error
	Busy() bool  // the shell runs something
	Dir() string // where the shell is, "" if unknown
	Wait() int   // for the shell to end; returns its exit code
	Hangup()     // tells everything in the terminal that it closes
	Left() bool  // what was told is still there
	Kill()       // ends what did not listen
	Close()      // frees the terminal; a blocked Read returns
}

const inputLimit = 8 << 20

// Times; tests shorten them.
var (
	readWait  = 25 * time.Second // the longest a read waits for output
	watchTime = 6 * time.Second  // how long a view's word that it is watched holds
	lookEvery = 500 * time.Millisecond
	graceTime = 2 * time.Second // for programs to end by themselves
)

type session struct {
	id    string
	shell shell
	proxy bool
	t     terminal
	tell  func(s *session, text bilingual)
	after func() time.Duration // how long a command runs before its end is told

	mu      sync.Mutex
	name    string // given by the user
	dir     string // where it started
	out     record
	more    chan struct{} // closed when there is output, or the end
	acked   int64         // how far the view has read
	polled  time.Time
	watched time.Time // until then the user is looking at it
	ending  bool      // closed by the user
	over    bool
	code    int
	input   []byte
	typed   chan struct{}
	done    chan struct{}
}

func newSession(sh shell, dir string, proxy bool, t terminal, tell func(*session, bilingual), after func() time.Duration) *session {
	s := &session{id: newID(), shell: sh, dir: dir, proxy: proxy, t: t, tell: tell, after: after,
		more: make(chan struct{}), typed: make(chan struct{}, 1), done: make(chan struct{})}
	go s.run()
	go s.write()
	go s.look()
	return s
}

// wake tells waiting reads. The caller holds mu.
func (s *session) wake() {
	close(s.more)
	s.more = make(chan struct{})
}

func (s *session) run() {
	read := make(chan struct{})
	go func() {
		defer close(read)
		p := make([]byte, 32<<10)
		for {
			n, err := s.t.Read(p)
			if n > 0 {
				s.mu.Lock()
				bell := s.out.add(p[:n])
				s.wake()
				bell = bell && time.Now().After(s.watched)
				s.mu.Unlock()
				if bell {
					s.tell(s, both("需要你看一下"))
				}
				s.hold()
			}
			if err != nil {
				return
			}
		}
	}()
	code := s.t.Wait()
	// What the shell left in the terminal is still read.
	select {
	case <-read:
	case <-time.After(300 * time.Millisecond):
	}
	s.t.Close()
	for reading := true; reading; {
		select {
		case <-read:
			reading = false
		case <-time.After(graceTime):
			reading = s.behind() // still being shown
		}
	}
	s.mu.Lock()
	s.over, s.code = true, code
	s.wake()
	lost := s.shell.host != nil && code == disconnected && !s.ending && time.Now().After(s.watched)
	s.mu.Unlock()
	if lost {
		s.tell(s, both("连接已断开"))
	}
	close(s.done)
}

// hold waits while a view that reads is far behind, so that the program
// slows down instead of the view losing output.
func (s *session) hold() {
	for s.behind() {
		select {
		case <-s.done:
			return
		case <-time.After(5 * time.Millisecond):
		}
	}
}

func (s *session) behind() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.out.end()-s.acked > lagLimit && time.Since(s.polled) < 3*time.Second
}

type reading struct {
	Text  string `json:"text"`
	Next  int64  `json:"next"`
	End   int64  `json:"end"` // of the output so far
	Reset bool   `json:"reset"`
	Over  bool   `json:"over"`
	Code  int    `json:"code"`
}

// Read returns output from a position on, waiting for some if there is none.
func (s *session) Read(ctx context.Context, from int64) reading {
	ctx, cancel := context.WithTimeout(ctx, readWait)
	defer cancel()
	for {
		s.mu.Lock()
		s.polled = time.Now()
		if from <= s.out.end() {
			s.acked = from
		}
		text, next, reset := s.out.chunk(from, s.over)
		r := reading{Text: text, Next: next, End: s.out.end(), Reset: reset, Over: s.over && next == s.out.end(), Code: s.code}
		more := s.more
		s.mu.Unlock()
		if text != "" || reset || r.Over {
			return r
		}
		select {
		case <-more:
		case <-ctx.Done():
			return r
		}
	}
}

// Type queues input. Writing may block for as long as the program does not
// read, which no request should wait for.
func (s *session) Type(data string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.over {
		return errors.New("终端已结束")
	}
	if len(s.input)+len(data) > inputLimit {
		return errors.New("程序没有在读取输入")
	}
	s.input = append(s.input, data...)
	select {
	case s.typed <- struct{}{}:
	default:
	}
	return nil
}

func (s *session) write() {
	for {
		select {
		case <-s.done:
			return
		case <-s.typed:
		}
		s.mu.Lock()
		p := s.input
		s.input = nil
		s.mu.Unlock()
		if _, err := s.t.Write(p); err != nil {
			return
		}
	}
}

// Run types a command once the shell is ready for it: after its first
// output has settled.
func (s *session) Run(command string) {
	end := time.Now().Add(5 * time.Second)
	last, since := int64(0), time.Now()
	for time.Now().Before(end) {
		select {
		case <-s.done:
			return
		case <-time.After(50 * time.Millisecond):
		}
		s.mu.Lock()
		now := s.out.end()
		s.mu.Unlock()
		if now != last {
			last, since = now, time.Now()
		} else if now > 0 && time.Since(since) > 300*time.Millisecond {
			break
		}
	}
	s.Type(command + "\r")
}

// look tells when something that ran for long has ended.
func (s *session) look() {
	var since time.Time
	for {
		select {
		case <-s.done:
			return
		case <-time.After(lookEvery):
		}
		busy := s.t.Busy()
		if busy && since.IsZero() {
			since = time.Now()
		}
		if busy || since.IsZero() {
			continue
		}
		took := time.Since(since)
		since = time.Time{}
		s.mu.Lock()
		watched := time.Now().Before(s.watched)
		s.mu.Unlock()
		if !watched && took >= s.after() {
			s.tell(s, both("命令已结束，用时 %s", spoken(took)))
		}
	}
}

func (s *session) watch() {
	s.mu.Lock()
	s.watched = time.Now().Add(watchTime)
	s.mu.Unlock()
}

// End closes the terminal and what runs in it, also what outlives the shell.
func (s *session) End() {
	s.mu.Lock()
	s.ending = true
	s.mu.Unlock()
	s.t.Hangup()
	for end := time.Now().Add(graceTime); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		select {
		case <-s.done:
			if !s.t.Left() {
				return
			}
		default:
		}
	}
	s.t.Kill()
}
