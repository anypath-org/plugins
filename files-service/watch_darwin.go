package main

import (
	"errors"
	"path/filepath"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// watchTree on macOS: kqueue on every folder (entries added, removed or
// renamed show at once), plus reading the whole tree again every few
// seconds for changes inside files, which kqueue reports only per file.
// FSEvents would need cgo.
func watchTree(root string, report func(string), failed func(error)) (func(), error) {
	kq, err := unix.Kqueue()
	if err != nil {
		return nil, err
	}
	unix.CloseOnExec(kq)
	k := &kqueue{kq: kq, root: root, fds: map[string]int{}, dirs: map[int]string{}, done: make(chan struct{})}
	k.scan = newScanner(root, report)
	k.scan.watch = k.watch
	k.scan.unwatch = k.unwatch
	if err := k.scan.add("."); err != nil {
		k.closeAll()
		return nil, err
	}
	k.wg.Add(1)
	go k.loop(failed)
	var once sync.Once
	return func() {
		once.Do(func() {
			close(k.done)
			k.wg.Wait()
			k.closeAll()
		})
	}, nil
}

var errTooManyFolders = errors.New("文件夹太多，超出本机可同时打开的文件数")

type kqueue struct {
	kq   int
	root string
	fds  map[string]int // folder → descriptor
	dirs map[int]string
	scan *scanner
	done chan struct{}
	wg   sync.WaitGroup
}

func (k *kqueue) watch(rel string) error {
	if _, ok := k.fds[rel]; ok {
		return nil
	}
	fd, err := unix.Open(filepath.Join(k.root, filepath.FromSlash(rel)), unix.O_EVTONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.EMFILE) || errors.Is(err, unix.ENFILE) {
		return errTooManyFolders
	}
	if err != nil {
		return nil // unreadable folders are found by the next full read
	}
	var ev unix.Kevent_t
	unix.SetKevent(&ev, fd, unix.EVFILT_VNODE, unix.EV_ADD|unix.EV_CLEAR)
	ev.Fflags = unix.NOTE_WRITE | unix.NOTE_DELETE | unix.NOTE_RENAME | unix.NOTE_EXTEND | unix.NOTE_ATTRIB | unix.NOTE_LINK
	if _, err := unix.Kevent(k.kq, []unix.Kevent_t{ev}, nil, nil); err != nil {
		unix.Close(fd)
		return nil
	}
	k.fds[rel] = fd
	k.dirs[fd] = rel
	return nil
}

// unwatch closes the descriptor, which also removes its kqueue event.
func (k *kqueue) unwatch(rel string) {
	if fd, ok := k.fds[rel]; ok {
		unix.Close(fd)
		delete(k.fds, rel)
		delete(k.dirs, fd)
	}
}

func (k *kqueue) closeAll() {
	for rel := range k.fds {
		k.unwatch(rel)
	}
	unix.Close(k.kq)
}

func (k *kqueue) loop(failed func(error)) {
	defer k.wg.Done()
	events := make([]unix.Kevent_t, 64)
	wait := unix.NsecToTimespec(int64(500 * time.Millisecond))
	next := time.Now().Add(rescanEvery(0))
	for {
		select {
		case <-k.done:
			return
		default:
		}
		n, err := unix.Kevent(k.kq, nil, events, &wait)
		if err != nil && !errors.Is(err, unix.EINTR) {
			failed(err)
			return
		}
		seen := map[string]bool{}
		for _, ev := range events[:max(n, 0)] {
			rel, ok := k.dirs[int(ev.Ident)]
			if !ok || seen[rel] {
				continue
			}
			seen[rel] = true
			if err := k.scan.diff(rel); err != nil {
				failed(err)
				return
			}
		}
		if time.Now().After(next) {
			took, err := k.scan.all()
			if err != nil {
				failed(err)
				return
			}
			next = time.Now().Add(rescanEvery(took))
		}
	}
}
