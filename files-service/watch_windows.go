package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// watchTree on Windows: one ReadDirectoryChangesW over the whole tree. A
// full buffer (no entries returned) reports "." (read everything again).
func watchTree(root string, report func(string), failed func(error)) (func(), error) {
	name, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, err
	}
	ready, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	quit, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		windows.CloseHandle(ready)
		windows.CloseHandle(h)
		return nil, err
	}
	w := &dirChanges{root: root, h: h, ready: ready, quit: quit, report: report, failed: failed}
	if err := w.read(); err != nil {
		w.close()
		return nil, err
	}
	w.wg.Add(1)
	go w.loop()
	var once sync.Once
	return func() {
		once.Do(func() {
			windows.SetEvent(quit)
			w.wg.Wait()
			w.close()
		})
	}, nil
}

const dirChangesMask = windows.FILE_NOTIFY_CHANGE_FILE_NAME | windows.FILE_NOTIFY_CHANGE_DIR_NAME |
	windows.FILE_NOTIFY_CHANGE_SIZE | windows.FILE_NOTIFY_CHANGE_LAST_WRITE | windows.FILE_NOTIFY_CHANGE_CREATION

type dirChanges struct {
	root           string
	h, ready, quit windows.Handle
	ov             windows.Overlapped
	buf            [64 << 10]byte // network shares refuse larger buffers
	report         func(string)
	failed         func(error)
	wg             sync.WaitGroup
}

func (w *dirChanges) read() error {
	w.ov = windows.Overlapped{HEvent: w.ready}
	err := windows.ReadDirectoryChanges(w.h, &w.buf[0], uint32(len(w.buf)), true, dirChangesMask, nil, &w.ov, 0)
	if errors.Is(err, windows.ERROR_IO_PENDING) {
		return nil
	}
	return err
}

func (w *dirChanges) isDir(rel string) bool {
	fi, err := os.Lstat(filepath.Join(w.root, filepath.FromSlash(rel)))
	return err == nil && fi.IsDir()
}

func (w *dirChanges) close() {
	windows.CloseHandle(w.h)
	windows.CloseHandle(w.ready)
	windows.CloseHandle(w.quit)
}

func (w *dirChanges) loop() {
	defer w.wg.Done()
	for {
		ev, err := windows.WaitForMultipleObjects([]windows.Handle{w.ready, w.quit}, false, windows.INFINITE)
		if err != nil {
			w.failed(err)
			return
		}
		if ev != windows.WAIT_OBJECT_0 {
			windows.CancelIoEx(w.h, &w.ov)
			var n uint32
			windows.GetOverlappedResult(w.h, &w.ov, &n, true)
			return
		}
		var n uint32
		err = windows.GetOverlappedResult(w.h, &w.ov, &n, false)
		windows.ResetEvent(w.ready)
		switch {
		case errors.Is(err, windows.ERROR_NOTIFY_ENUM_DIR):
			w.report(".")
		case err != nil:
			w.failed(err)
			return
		case n == 0:
			w.report(".")
		default:
			w.parse(n)
		}
		if err := w.read(); err != nil {
			w.failed(err)
			return
		}
	}
}

func (w *dirChanges) parse(n uint32) {
	for off := uint32(0); off+12 <= n; {
		info := (*windows.FileNotifyInformation)(unsafe.Pointer(&w.buf[off]))
		chars := unsafe.Slice(&info.FileName, info.FileNameLength/2)
		rel := cleanChange(windows.UTF16ToString(chars))
		// A folder is "modified" whenever its entries change; those
		// entries are reported themselves.
		if rel != "" && !(info.Action == windows.FILE_ACTION_MODIFIED && w.isDir(rel)) {
			w.report(rel)
		}
		if info.NextEntryOffset == 0 {
			return
		}
		off += info.NextEntryOffset
	}
}
