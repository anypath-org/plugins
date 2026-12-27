package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// SyncTask keeps a folder of this computer in step with a share (or a
// folder in it) on another device of the account (openspec files-sync).
// Tasks live in <data>/sync/tasks.json; commands and the settings view
// write it, the running program rereads it when it changes.
type SyncTask struct {
	ID         string `json:"id"`
	Device     string `json:"device"`
	DeviceName string `json:"deviceName,omitempty"`
	Share      string `json:"share"`
	Path       string `json:"path,omitempty"` // inside the share, "" for all of it
	Local      string `json:"local"`
	Created    int64  `json:"created"`
	Paused     bool   `json:"paused,omitempty"`
}

// Source names where the files come from: 设备 / 共享 / 路径.
func (t SyncTask) Source() string {
	name := t.DeviceName
	if name == "" {
		name = t.Device[:min(8, len(t.Device))]
	}
	s := name + " / " + t.Share
	if t.Path != "" {
		s += " / " + strings.ReplaceAll(t.Path, "/", " / ")
	}
	return s
}

type syncTasks struct {
	file string
	mu   sync.Mutex
	mod  time.Time
	list []SyncTask
}

func (s *syncTasks) List() []SyncTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	fi, err := os.Stat(s.file)
	if err != nil {
		s.list, s.mod = nil, time.Time{}
		return nil
	}
	if !fi.ModTime().Equal(s.mod) {
		var list []SyncTask
		if b, err := os.ReadFile(s.file); err == nil && json.Unmarshal(b, &list) == nil {
			s.list = list
		}
		s.mod = fi.ModTime()
	}
	return append([]SyncTask(nil), s.list...)
}

// change applies edit to the list and saves it.
func (s *syncTasks) change(edit func([]SyncTask) ([]SyncTask, error)) error {
	list, err := edit(s.List())
	if err != nil {
		return err
	}
	if list == nil {
		list = []SyncTask{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.file), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(list, "", " ")
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.file); err != nil {
		return err
	}
	s.mod = time.Time{}
	return nil
}

var (
	deviceID    = regexp.MustCompile(`^[a-f0-9]{32}$`)
	errNoTask   = errors.New("没有这个同步任务")
	errBadSync  = errors.New("同步任务无效")
	errSyncPath = errors.New("请选择本机的完整路径")
)

// within reports whether a is b or inside it.
func within(a, b string) bool {
	if syncOS == "windows" || syncOS == "darwin" {
		a, b = strings.ToLower(a), strings.ToLower(b)
	}
	rel, err := filepath.Rel(b, a)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// prepare checks a new task against the existing ones and fills it in.
func prepare(t SyncTask, list []SyncTask, now time.Time) (SyncTask, error) {
	t.Path = strings.Trim(t.Path, "/")
	switch {
	case !deviceID.MatchString(t.Device):
		return t, errors.New("设备无效")
	case !validShareName(t.Share):
		return t, errors.New("共享名称无效")
	case !filepath.IsAbs(t.Local):
		return t, errSyncPath
	}
	if t.Path != "" {
		for _, seg := range strings.Split(t.Path, "/") {
			if seg == "" || seg == "." || seg == ".." || internal(seg) {
				return t, errors.New("共享内的路径无效")
			}
		}
	}
	t.Local = filepath.Clean(t.Local)
	for _, seg := range strings.Split(filepath.ToSlash(t.Local), "/") {
		if internal(seg) {
			return t, errors.New("不能同步到 AnyPath 自己的文件夹里")
		}
	}
	for _, o := range list {
		if within(t.Local, o.Local) || within(o.Local, t.Local) {
			return t, fmt.Errorf("与同步任务「%s」的本机文件夹重叠（%s）", o.Source(), o.Local)
		}
	}
	if fi, err := os.Stat(t.Local); err != nil || !fi.IsDir() {
		return t, errors.New("本机文件夹不存在：" + t.Local)
	}
	t.ID = randomID()
	t.Created = now.UnixMilli()
	t.Paused = false
	return t, nil
}

const syncUsage = "用法：sync list | sync add 设备ID 共享[/路径] 本机文件夹 | sync pause|resume|remove 编号"

// syncCommand is `plugin exec … sync …`. The running program picks the
// change up within a few seconds.
func syncCommand(m *syncManager, args []string, out io.Writer) error {
	switch {
	case len(args) == 1 && args[0] == "list":
		list := m.tasks.List()
		if len(list) == 0 {
			fmt.Fprintln(out, say("没有同步任务"))
		}
		for _, t := range list {
			state := "同步中"
			if t.Paused {
				state = "已暂停"
			}
			fmt.Fprintf(out, "%s\t%s\t%s\t%s\n", t.ID, say(state), t.Source(), t.Local)
		}
		return nil
	case len(args) == 4 && args[0] == "add":
		share, rel, _ := strings.Cut(strings.Trim(args[2], "/"), "/")
		local, err := filepath.Abs(args[3])
		if err != nil {
			return err
		}
		t, err := m.Add(SyncTask{Device: args[1], Share: share, Path: path.Clean("/" + rel)[1:], Local: local})
		if err != nil {
			return err
		}
		fmt.Fprintln(out, say("已添加同步任务"), t.ID)
		return nil
	case len(args) == 2 && (args[0] == "pause" || args[0] == "resume"):
		if err := m.Pause(args[1], args[0] == "pause"); err != nil {
			return err
		}
		fmt.Fprintln(out, say(map[bool]string{true: "已暂停", false: "已继续"}[args[0] == "pause"]))
		return nil
	case len(args) == 2 && args[0] == "remove":
		if err := m.Remove(args[1]); err != nil {
			return err
		}
		fmt.Fprintln(out, say("已删除同步任务，本机文件夹中的文件不受影响"))
		return nil
	}
	return errors.New(syncUsage)
}
