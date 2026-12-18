package main

import (
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Change notification for syncing devices (openspec files-sync). A share
// folder is watched while someone waits on it: GET …?watch=<cursor> holds
// until something below the requested folder changes, then answers which
// paths changed. Readers re-read those paths; the events themselves carry
// no meaning across systems.
//
// Answers:
//
//	{"cursor": c}                      nothing changed in time, or the first call
//	{"cursor": c, "paths": [...]}      changed paths relative to the folder; "" is the whole folder
//	{"cursor": c, "reset": true}       events were lost: read the whole folder again
//	{"cursor": c, "poll": 60}          the folder cannot be watched: check every 60 seconds
var (
	watchWait  = 25 * time.Second // below the device proxy's 30-second header limit
	watchMerge = 300 * time.Millisecond
	watchIdle  = 2 * time.Minute
	watchKeep  = 4096
	watchPaths = 1000
)

// startWatch watches a folder tree: report gets changed paths relative to
// root, "." when anything may have changed; failed ends the watch. It is a
// variable so tests can make watching fail.
var startWatch = watchTree

type change struct {
	seq int64
	rel string
}

type folderWatch struct {
	id   string
	mu   sync.Mutex
	seq  int64
	kept []change
	lost int64 // changes up to this sequence are no longer kept
	poll string
	wake chan struct{}
	subs int
	stop func()
}

func (f *folderWatch) add(rel string) {
	f.mu.Lock()
	f.seq++
	f.kept = append(f.kept, change{f.seq, rel})
	if len(f.kept) > watchKeep {
		drop := len(f.kept) - watchKeep
		f.lost = f.kept[drop-1].seq
		f.kept = append([]change(nil), f.kept[drop:]...)
	}
	close(f.wake)
	f.wake = make(chan struct{})
	f.mu.Unlock()
}

func (f *folderWatch) fail(err error) {
	f.mu.Lock()
	f.poll = err.Error()
	f.mu.Unlock()
	f.add(".")
}

type watchHub struct {
	mu      sync.Mutex
	folders map[string]*folderWatch
}

func randomID() string {
	b := make([]byte, 6)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// acquire returns the watch of a share folder, starting it if needed.
func (h *watchHub) acquire(dir string) *folderWatch {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.folders == nil {
		h.folders = map[string]*folderWatch{}
	}
	f := h.folders[dir]
	if f == nil {
		f = &folderWatch{id: randomID(), wake: make(chan struct{})}
		stop, err := startWatch(dir, f.add, f.fail)
		if err != nil {
			f.poll = err.Error()
			stop = func() {}
		}
		f.stop = stop
		h.folders[dir] = f
	}
	f.subs++
	return f
}

// release stops a watch nobody waited on for watchIdle.
func (h *watchHub) release(dir string, f *folderWatch) {
	h.mu.Lock()
	f.subs--
	h.mu.Unlock()
	time.AfterFunc(watchIdle, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if f.subs == 0 && h.folders[dir] == f {
			delete(h.folders, dir)
			f.stop()
		}
	})
}

// Close stops every watch.
func (h *watchHub) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for dir, f := range h.folders {
		delete(h.folders, dir)
		f.stop()
	}
}

// below maps a change of the share (rel to its root) into the requested
// folder (under, "." for the root): "" for the whole folder, or the path
// inside it; ok is false when the change lies elsewhere.
func below(rel, under string) (string, bool) {
	switch {
	case rel == ".":
		return "", true
	case under == ".":
		return rel, true
	case rel == under || strings.HasPrefix(under, rel+"/"):
		return "", true
	case strings.HasPrefix(rel, under+"/"):
		return rel[len(under)+1:], true
	}
	return "", false
}

func (s *Service) watch(w http.ResponseWriter, r *http.Request, t target) {
	dir, err := filepath.Abs(t.share.Path)
	if err != nil {
		fail(w, 503, "共享目录不可用")
		return
	}
	f := s.watches.acquire(dir)
	defer s.watches.release(dir, f)
	answer := func(v map[string]any) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, v)
	}
	f.mu.Lock()
	cursor := f.id + "." + strconv.FormatInt(f.seq, 10)
	poll := f.poll
	f.mu.Unlock()
	if poll != "" {
		answer(map[string]any{"cursor": cursor, "poll": 60, "reason": poll})
		return
	}
	id, at, _ := strings.Cut(r.URL.Query().Get("watch"), ".")
	since, err := strconv.ParseInt(at, 10, 64)
	if id == "" {
		answer(map[string]any{"cursor": cursor})
		return
	}
	f.mu.Lock()
	lost := id != f.id || err != nil || since < f.lost || since > f.seq
	f.mu.Unlock()
	if lost {
		answer(map[string]any{"cursor": cursor, "reset": true})
		return
	}
	collect := func() (paths []string, last int64, poll string) {
		f.mu.Lock()
		defer f.mu.Unlock()
		seen := map[string]bool{}
		last = since
		for _, c := range f.kept {
			if c.seq <= since {
				continue
			}
			last = c.seq
			if p, ok := below(c.rel, t.rel); ok && !seen[p] {
				seen[p] = true
				paths = append(paths, p)
			}
		}
		if seen[""] || len(paths) > watchPaths {
			paths = []string{""}
		}
		return paths, max(last, since), f.poll
	}
	timeout := time.NewTimer(watchWait)
	defer timeout.Stop()
	for {
		f.mu.Lock()
		wake := f.wake
		f.mu.Unlock()
		paths, last, poll := collect()
		cursor := f.id + "." + strconv.FormatInt(last, 10)
		if poll != "" {
			answer(map[string]any{"cursor": cursor, "poll": 60, "reason": poll})
			return
		}
		if len(paths) > 0 {
			// Let a burst of changes (a copy, a save) arrive together.
			time.Sleep(watchMerge)
			paths, last, _ = collect()
			answer(map[string]any{"cursor": f.id + "." + strconv.FormatInt(last, 10), "paths": paths})
			return
		}
		select {
		case <-wake:
		case <-timeout.C:
			answer(map[string]any{"cursor": cursor})
			return
		case <-r.Context().Done():
			return
		}
	}
}

// cleanChange turns a reported name into a slash path; changes inside the
// service's own or system files give "".
func cleanChange(name string) string {
	rel := path.Clean(strings.ReplaceAll(name, `\`, "/"))
	for _, seg := range strings.Split(rel, "/") {
		if internal(seg) || system(seg) {
			return ""
		}
	}
	return rel
}
