package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

// Task downloads a folder of a drive into a folder of this computer.
type Task struct {
	ID    string `json:"id"`
	Drive string `json:"drive"` // Drive.ID
	Dir   string `json:"dir"`   // inside the drive, "" for all of it
	Local string `json:"local"`
	// Mirror keeps the downloaded files like those on the drive. Otherwise
	// every file is downloaded once and then left alone.
	Mirror bool `json:"mirror,omitempty"`
	// Later skips the files that are there when the task starts.
	Later  bool     `json:"later,omitempty"`
	Every  int      `json:"every"`          // minutes between checks
	Kind   string   `json:"kind,omitempty"` // a key of fileKinds, "custom" or "" for all
	Ext    []string `json:"ext,omitempty"`  // for "custom": lower case, without dot
	Min    int64    `json:"min,omitempty"`  // bytes, 0 for no limit
	Max    int64    `json:"max,omitempty"`
	Paused bool     `json:"paused,omitempty"`
	Note   string   `json:"note,omitempty"` // why the program paused it
}

var fileKinds = map[string][]string{
	"video":    {"mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "ts", "m2ts", "mts", "mpg", "mpeg", "rmvb", "rm", "3gp", "vob", "iso", "srt", "ass", "ssa", "sub", "idx", "sup", "vtt"},
	"audio":    {"mp3", "flac", "m4a", "aac", "wav", "ogg", "opus", "ape", "wma", "aiff", "alac", "dsf", "dff", "cue", "lrc"},
	"image":    {"jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "svg", "avif", "raw", "dng", "cr2", "cr3", "nef", "arw"},
	"document": {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "rtf", "odt", "ods", "odp", "epub", "mobi", "azw3"},
}

// wants reports whether the filter lets a file through.
func (t Task) wants(name string, size int64) bool {
	if size < t.Min || t.Max > 0 && size > t.Max {
		return false
	}
	if t.Kind == "" {
		return true
	}
	list := t.Ext
	if t.Kind != "custom" {
		list = fileKinds[t.Kind]
	}
	i := strings.LastIndexByte(name, '.')
	return i >= 0 && slices.Contains(list, strings.ToLower(name[i+1:]))
}

// sameFiles reports whether both tasks keep the same files in the same place,
// so that the record of one is valid for the other.
func (t Task) sameFiles(o Task) bool {
	return t.Drive == o.Drive && t.Dir == o.Dir && t.Local == o.Local
}

var errNoTask = errors.New("没有这个下载任务")

// Tasks keeps the tasks in <data>/downloads.json. Commands write it too; it
// is reread when it changes.
type Tasks struct {
	data string
	file string

	mu   sync.Mutex
	mod  time.Time
	size int64
	list []Task
}

func NewTasks(data string) *Tasks {
	return &Tasks{data: data, file: filepath.Join(data, "downloads.json")}
}

func (s *Tasks) read() error {
	fi, err := os.Stat(s.file)
	if errors.Is(err, os.ErrNotExist) {
		s.list, s.mod, s.size = nil, time.Time{}, 0
		return nil
	}
	if err != nil {
		return err
	}
	if fi.ModTime().Equal(s.mod) && fi.Size() == s.size {
		return nil
	}
	b, err := os.ReadFile(s.file)
	if err != nil {
		return err
	}
	var list []Task
	if json.Unmarshal(b, &list) != nil {
		return errors.New("下载任务列表已损坏：" + s.file)
	}
	s.list, s.mod, s.size = list, fi.ModTime(), fi.Size()
	return nil
}

// List returns the tasks.
func (s *Tasks) List() ([]Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.read()
	return slices.Clone(s.list), err
}

func (s *Tasks) Find(id string) (Task, error) {
	list, err := s.List()
	if err != nil {
		return Task{}, err
	}
	if i := slices.IndexFunc(list, func(t Task) bool { return t.ID == id }); i >= 0 {
		return list[i], nil
	}
	return Task{}, errNoTask
}

// Change edits the list and saves it.
func (s *Tasks) Change(edit func([]Task) ([]Task, error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.read(); err != nil {
		return err
	}
	list, err := edit(slices.Clone(s.list))
	if err != nil {
		return err
	}
	if list == nil {
		list = []Task{}
	}
	b, _ := json.MarshalIndent(list, "", " ")
	if err := writeFile(s.file, b); err != nil {
		return err
	}
	s.mod = time.Time{}
	return s.read()
}

// Put adds a task, or replaces the one with the same ID.
func (s *Tasks) Put(t Task) error {
	return s.Change(func(list []Task) ([]Task, error) {
		if err := overlap(list, t); err != nil {
			return nil, err
		}
		i := slices.IndexFunc(list, func(o Task) bool { return o.ID == t.ID })
		if i < 0 {
			return append(list, t), nil
		}
		list[i] = t
		return list, nil
	})
}

// Remove deletes the tasks for which match is true; downloaded files stay.
func (s *Tasks) Remove(match func(Task) bool) (int, error) {
	n := 0
	list, err := s.List()
	if err != nil || !slices.ContainsFunc(list, match) {
		return 0, err
	}
	err = s.Change(func(list []Task) ([]Task, error) {
		before := len(list)
		list = slices.DeleteFunc(list, match)
		n = before - len(list)
		return list, nil
	})
	return n, err
}

// writeFile replaces a private file of the program.
func writeFile(file string, b []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", b, 0600); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// check validates a task and puts it in its stored form.
func (t *Task) check() error {
	dir, ok := inside(t.Dir)
	if !ok {
		return errors.New("网盘目录无效")
	}
	t.Dir = dir
	t.Local = strings.TrimSpace(t.Local)
	if t.Local == "" {
		return errors.New("请选择本地文件夹")
	}
	if !filepath.IsAbs(t.Local) {
		return errors.New("请使用本地文件夹的完整路径")
	}
	t.Local = filepath.Clean(t.Local)
	if fi, err := os.Stat(t.Local); err != nil || !fi.IsDir() {
		return errors.New("本地文件夹不存在：" + t.Local)
	}
	if t.Every == 0 {
		t.Every = 15
	}
	if t.Every < 1 || t.Every > 7*24*60 {
		return errors.New("检查间隔须在 1 分钟到 7 天之间")
	}
	if t.Min < 0 || t.Max < 0 || t.Max > 0 && t.Min > t.Max {
		return errors.New("大小范围无效")
	}
	if t.Kind != "custom" {
		t.Ext = nil
		if t.Kind != "" && fileKinds[t.Kind] == nil {
			return errors.New("文件类型无效")
		}
		return nil
	}
	ext := []string{}
	for _, e := range t.Ext {
		e = strings.ToLower(strings.TrimLeft(strings.TrimSpace(e), "*."))
		if e != "" && !slices.Contains(ext, e) {
			ext = append(ext, e)
		}
	}
	if len(ext) == 0 || len(ext) > 100 {
		return errors.New("请填写扩展名，例如 mp4、mkv")
	}
	t.Ext = ext
	return nil
}

// fold is a name as the file system of this computer compares it.
func fold(name string) string {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(name)
	}
	return name
}

// overlap refuses two tasks that would write into each other's folder.
func overlap(list []Task, t Task) error {
	real := func(p string) string {
		if r, err := filepath.EvalSymlinks(p); err == nil {
			p = r
		}
		return strings.TrimRight(fold(p), string(filepath.Separator)) + string(filepath.Separator)
	}
	mine := real(t.Local)
	for _, o := range list {
		if theirs := real(o.Local); o.ID != t.ID && (strings.HasPrefix(mine, theirs) || strings.HasPrefix(theirs, mine)) {
			return errors.New("这个文件夹与另一个任务的重叠：" + o.Local)
		}
	}
	return nil
}
