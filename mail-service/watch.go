package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// Times of watching; tests shorten them.
var (
	checkEvery = 5 * time.Minute // while the server promises to tell (IDLE)
	pollEvery  = time.Minute     // when it cannot
	gather     = time.Second     // mail that comes together is told together
	retryFirst = 5 * time.Second
	retryLast  = 5 * time.Minute
	retryAuth  = 30 * time.Minute // often locked after too many attempts
)

// mark is how far an inbox has been seen.
type mark struct {
	Validity uint32 `json:"validity"`
	Next     uint32 `json:"next"` // UID
}

// marks are kept in <data>/seen.json, so that a restart repeats nothing.
type marks struct {
	mu   sync.Mutex
	file string
	list map[string]mark
}

func newMarks(data string) *marks {
	m := &marks{file: filepath.Join(data, "seen.json"), list: map[string]mark{}}
	if b, err := os.ReadFile(m.file); err == nil {
		json.Unmarshal(b, &m.list)
	}
	if m.list == nil {
		m.list = map[string]mark{}
	}
	return m
}

func (m *marks) get(id string) (mark, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	x, ok := m.list[id]
	return x, ok
}

func (m *marks) set(id string, x *mark) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if x == nil {
		delete(m.list, id)
	} else if m.list[id] == *x {
		return
	} else {
		m.list[id] = *x
	}
	writeFile(m.file, m.list)
}

// Status of an account, for the view.
type Status struct {
	State   string `json:"state"` // connecting, ok or error
	Error   string `json:"error,omitempty"`
	Login   bool   `json:"login,omitempty"` // must be signed in again
	Changes int    `json:"changes"`         // grows when the inbox changes
}

// watcher follows one inbox on a connection of its own.
type watcher struct {
	s      *Service
	id     string
	cancel context.CancelFunc
	done   chan struct{}

	mu     sync.Mutex
	status Status
}

func (w *watcher) set(f func(*Status)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	f(&w.status)
}

func (w *watcher) get() Status {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.status
}

func (w *watcher) stop() {
	w.cancel()
	<-w.done
}

func (w *watcher) run(ctx context.Context) {
	defer close(w.done)
	wait := retryFirst
	for ctx.Err() == nil {
		began := time.Now()
		err := w.session(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(began) > 2*retryLast {
			wait = retryFirst
		}
		pause := wait
		var auth *authError
		if errors.As(err, &auth) || errors.Is(err, errRelogin) {
			pause = retryAuth
		}
		w.set(func(s *Status) {
			s.State, s.Error, s.Login = "error", explain(err).Error(), errors.Is(err, errRelogin)
		})
		select {
		case <-ctx.Done():
			return
		case <-time.After(pause):
		}
		wait = min(wait*2, retryLast)
	}
}

// limited runs a command that must end soon: a connection can be dead
// without either side having said so.
func limited(c *imapclient.Client, f func() error) error {
	t := time.AfterFunc(opTimeout, func() { c.Close() })
	defer t.Stop()
	return f()
}

func (w *watcher) session(ctx context.Context) error {
	a, err := w.s.store.Get(w.id)
	if err != nil {
		return err
	}
	news := make(chan struct{}, 1)
	tell := func() {
		w.set(func(s *Status) { s.Changes++ })
		select {
		case news <- struct{}{}:
		default:
		}
	}
	h := &imapclient.UnilateralDataHandler{
		Expunge: func(uint32) { tell() },
		Mailbox: func(d *imapclient.UnilateralDataMailbox) {
			if d.NumMessages != nil {
				tell()
			}
		},
		// Fetch data must be read; flags changed elsewhere only refresh.
		Fetch: func(m *imapclient.FetchMessageData) {
			m.Collect()
			w.set(func(s *Status) { s.Changes++ })
		},
	}
	dial, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	cr, err := w.s.credential(dial, a)
	if err != nil {
		return err
	}
	c, err := w.s.net.imap(dial, a, cr, h)
	if err != nil {
		return w.s.failed(a, err)
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	var box *imap.SelectData
	if err := limited(c, func() (err error) { box, err = c.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait(); return }); err != nil {
		return err
	}
	at, known := w.s.marks.get(w.id)
	if !known || at.Validity != box.UIDValidity {
		at = mark{box.UIDValidity, uint32(box.UIDNext)}
		if at.Next == 0 {
			if at.Next, err = after(c, box.NumMessages); err != nil {
				return err
			}
		}
		w.s.marks.set(w.id, &at)
	}
	for {
		if err := limited(c, func() error { return w.check(c, &at) }); err != nil {
			return err
		}
		w.set(func(s *Status) { s.State, s.Error, s.Login = "ok", "", false })
		if err := w.wait(ctx, c, news); err != nil {
			return err
		}
	}
}

// after returns the UID following that of the last message, for servers
// that do not announce it.
func after(c *imapclient.Client, n uint32) (uint32, error) {
	if n == 0 {
		return 1, nil
	}
	list, err := c.Fetch(imap.SeqSetNum(n), &imap.FetchOptions{UID: true}).Collect()
	if err != nil || len(list) == 0 {
		return 1, err
	}
	return uint32(list[0].UID) + 1, nil
}

// wait returns when there may be new mail.
func (w *watcher) wait(ctx context.Context, c *imapclient.Client, news chan struct{}) error {
	every := pollEvery
	var idle *imapclient.IdleCommand
	if c.Caps().Has(imap.CapIdle) {
		every = checkEvery
		if err := limited(c, func() (err error) { idle, err = c.Idle(); return }); err != nil {
			return err
		}
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.Closed():
		return errors.New("connection closed")
	case <-news:
		time.Sleep(gather)
	case <-time.After(every):
	}
	if idle != nil {
		if err := limited(c, func() error { idle.Close(); return idle.Wait() }); err != nil {
			return err
		}
	}
	return limited(c, func() error { return c.Noop().Wait() })
}

// check tells of unread mail that came since at.
func (w *watcher) check(c *imapclient.Client, at *mark) error {
	// "next:*" always includes the last message, however old.
	list, err := rows(c, imap.UIDSet{imap.UIDRange{Start: imap.UID(at.Next), Stop: 0}})
	if err != nil {
		return err
	}
	fresh := []Item{}
	next := at.Next
	for _, m := range list {
		if m.UID < at.Next {
			continue
		}
		next = max(next, m.UID+1)
		if !m.Seen {
			fresh = append(fresh, m)
		}
	}
	if next == at.Next {
		return nil
	}
	at.Next = next
	w.s.marks.set(w.id, at)
	w.set(func(s *Status) { s.Changes++ })
	// Asked again: the setting may have changed since connecting.
	a, err := w.s.store.Get(w.id)
	if err != nil || a.Quiet || len(fresh) == 0 {
		return nil
	}
	if len(fresh) >= 3 {
		w.s.notify(fmt.Sprintf("%s-%d", w.id, fresh[0].UID), asIs(a.Email), both("收到 %d 封新邮件", len(fresh)))
		return nil
	}
	for i := len(fresh) - 1; i >= 0; i-- {
		m := fresh[i]
		from, subject := both("未知发件人"), asIs(m.Subject)
		if len(m.From) > 0 {
			if from = asIs(m.From[0].Name); m.From[0].Name == "" {
				from = asIs(m.From[0].Addr)
			}
		}
		if m.Subject == "" {
			subject = both("（无主题）")
		}
		w.s.notify(fmt.Sprintf("%s-%d", w.id, m.UID), from, subject)
	}
	return nil
}
