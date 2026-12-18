package main

import (
	"errors"
	"io/fs"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/unix"
)

// watchTree on Linux: one inotify watch per folder. New folders are added
// as they appear; a full queue reports "." (read everything again).
func watchTree(root string, report func(string), failed func(error)) (func(), error) {
	fd, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		return nil, err
	}
	in := &inotify{fd: fd, root: root, dirs: map[int]string{}, report: report, failed: failed, done: make(chan struct{})}
	if err := in.addTree("."); err != nil {
		unix.Close(fd)
		return nil, err
	}
	in.wg.Add(1)
	go in.loop()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(in.done)
			in.wg.Wait()
			unix.Close(fd)
		})
	}, nil
}

const inotifyMask = unix.IN_CREATE | unix.IN_DELETE | unix.IN_MODIFY | unix.IN_CLOSE_WRITE |
	unix.IN_MOVED_FROM | unix.IN_MOVED_TO | unix.IN_ATTRIB | unix.IN_DELETE_SELF |
	unix.IN_MOVE_SELF | unix.IN_ONLYDIR | unix.IN_DONT_FOLLOW | unix.IN_EXCL_UNLINK

var errShareGone = errors.New("共享目录已被移走或删除")

var errWatchLimit = errors.New("文件夹太多，超出系统的监听上限（fs.inotify.max_user_watches）")

type inotify struct {
	fd     int
	root   string
	mu     sync.Mutex
	dirs   map[int]string // watch descriptor → folder relative to root
	report func(string)
	failed func(error)
	done   chan struct{}
	wg     sync.WaitGroup
}

// addTree watches rel and every folder below it.
func (in *inotify) addTree(rel string) error {
	start := filepath.Join(in.root, filepath.FromSlash(rel))
	return filepath.WalkDir(start, func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		if p != start && (internal(d.Name()) || d.Type()&fs.ModeSymlink != 0) {
			return fs.SkipDir
		}
		wd, err := unix.InotifyAddWatch(in.fd, p, inotifyMask)
		if errors.Is(err, unix.ENOSPC) {
			return errWatchLimit
		}
		if err != nil {
			return nil // unreadable folders are found by the next full read
		}
		r, _ := filepath.Rel(in.root, p)
		in.mu.Lock()
		in.dirs[wd] = filepath.ToSlash(r)
		in.mu.Unlock()
		return nil
	})
}

// forget stops watching rel and the folders below it (moved away).
func (in *inotify) forget(rel string) {
	in.mu.Lock()
	defer in.mu.Unlock()
	for wd, d := range in.dirs {
		if d == rel || strings.HasPrefix(d, rel+"/") {
			unix.InotifyRmWatch(in.fd, uint32(wd))
			delete(in.dirs, wd)
		}
	}
}

func (in *inotify) loop() {
	defer in.wg.Done()
	buf := make([]byte, 64<<10)
	fds := []unix.PollFd{{Fd: int32(in.fd), Events: unix.POLLIN}}
	for {
		select {
		case <-in.done:
			return
		default:
		}
		n, err := unix.Poll(fds, 500)
		if err != nil && !errors.Is(err, unix.EINTR) {
			in.failed(err)
			return
		}
		if n <= 0 {
			continue
		}
		size, err := unix.Read(in.fd, buf)
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			in.failed(err)
			return
		}
		for off := 0; off+unix.SizeofInotifyEvent <= size; {
			ev := (*unix.InotifyEvent)(unsafe.Pointer(&buf[off]))
			name := strings.TrimRight(string(buf[off+unix.SizeofInotifyEvent:off+unix.SizeofInotifyEvent+int(ev.Len)]), "\x00")
			off += unix.SizeofInotifyEvent + int(ev.Len)
			in.handle(int(ev.Wd), ev.Mask, name)
		}
	}
}

func (in *inotify) handle(wd int, mask uint32, name string) {
	if mask&unix.IN_Q_OVERFLOW != 0 {
		in.report(".")
		return
	}
	in.mu.Lock()
	dir, ok := in.dirs[wd]
	if mask&unix.IN_IGNORED != 0 {
		delete(in.dirs, wd)
	}
	in.mu.Unlock()
	if !ok || mask&unix.IN_IGNORED != 0 {
		return
	}
	if name == "" {
		// Events of a folder itself are reported by its parent, except
		// for the share folder.
		if dir == "." && mask&(unix.IN_DELETE_SELF|unix.IN_MOVE_SELF) != 0 {
			in.failed(errShareGone)
		}
		return
	}
	if internal(name) || system(name) {
		return
	}
	rel := path.Join(dir, name)
	if mask&unix.IN_ISDIR != 0 {
		if mask&unix.IN_MOVED_FROM != 0 {
			in.forget(rel)
		}
		if mask&(unix.IN_CREATE|unix.IN_MOVED_TO) != 0 {
			if err := in.addTree(rel); err != nil {
				in.failed(err)
			}
		}
	}
	in.report(rel)
}
