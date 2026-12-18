package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// Runner checks the tasks when they are due. Only the serving program has
// one that loops; commands use it for the task list alone.
type Runner struct {
	drives *Drives
	tasks  *Tasks
	wake   chan struct{}

	mu     sync.Mutex
	active map[string]*active
	states map[string]*state
	due    map[string]due
	held   map[string]int // not to be started while being changed
}

type active struct {
	*check
	stop context.CancelFunc
	done chan struct{}
}

type due struct {
	at    time.Time // wall clock: it goes on while the computer sleeps
	fails int
}

func NewRunner(drives *Drives) *Runner {
	r := &Runner{drives: drives, tasks: NewTasks(drives.store.data), wake: make(chan struct{}, 1),
		active: map[string]*active{}, states: map[string]*state{}, due: map[string]due{}, held: map[string]int{}}
	drives.replaced = r.replaced
	return r
}

// Loop runs until ctx ends.
func (r *Runner) Loop(ctx context.Context) {
	var cleaned time.Time
	for ctx.Err() == nil {
		now := time.Now().Round(0)
		r.tick(ctx, now)
		// Once a day: reading the trash wakes a sleeping disk.
		if now.Sub(cleaned).Abs() > 24*time.Hour {
			cleaned = now
			if list, err := r.tasks.List(); err == nil {
				cleanTrash(list, now)
			}
		}
		select {
		case <-ctx.Done():
		case <-r.wake:
		case <-time.After(5 * time.Second):
		}
	}
}

func (r *Runner) poke() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// tick starts what is due and stops what was paused or removed.
func (r *Runner) tick(ctx context.Context, now time.Time) {
	list, err := r.tasks.List()
	if err != nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	runs := map[string]bool{}
	for _, t := range list {
		runs[t.ID] = !t.Paused
	}
	for id, a := range r.active {
		if !runs[id] {
			a.stop()
		}
	}
	// Records of tasks a command removed.
	files, _ := os.ReadDir(filepath.Join(r.tasks.data, "downloads"))
	for _, e := range files {
		id, ok := strings.CutSuffix(e.Name(), ".json")
		if !ok { // being written
			continue
		}
		if _, ok := runs[id]; !ok && r.active[id] == nil {
			os.Remove(filepath.Join(r.tasks.data, "downloads", e.Name()))
			delete(r.states, id)
			delete(r.due, id)
		}
	}
	for _, t := range list {
		// After the clock was set back a time may lie too far ahead.
		every := time.Duration(t.Every) * time.Minute
		if d := r.due[t.ID]; t.Paused || r.active[t.ID] != nil || r.held[t.ID] > 0 || now.Before(d.at) && d.at.Sub(now) <= every {
			continue
		}
		r.start(ctx, t)
	}
}

// state returns the record of a task. The caller holds mu.
func (r *Runner) state(id string) *state {
	if r.states[id] == nil {
		r.states[id] = loadState(stateFile(r.tasks.data, id))
	}
	return r.states[id]
}

func (r *Runner) start(ctx context.Context, t Task) {
	ctx, stop := context.WithCancel(ctx)
	a := &active{check: &check{task: t, st: r.state(t.ID), now: progress{Phase: "scan"}}, stop: stop, done: make(chan struct{})}
	r.active[t.ID] = a
	go func() {
		ok := a.run(ctx, r.drives)
		r.mu.Lock()
		defer r.mu.Unlock()
		every := time.Duration(t.Every) * time.Minute
		d := due{at: time.Now().Round(0)}
		switch {
		case ctx.Err() != nil: // due again when it goes on
		case ok:
			d.at = d.at.Add(every)
		default:
			d.fails = r.due[t.ID].fails + 1
			d.at = d.at.Add(min(every, time.Minute<<min(d.fails-1, 10)))
		}
		r.due[t.ID] = d
		delete(r.active, t.ID)
		stop()
		close(a.done)
	}()
}

// hold stops a running check, waits for it and keeps the task from being
// started until release is called.
func (r *Runner) hold(id string) (release func(), err error) {
	r.mu.Lock()
	r.held[id]++
	a := r.active[id]
	r.mu.Unlock()
	release = func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.held[id]--; r.held[id] == 0 {
			delete(r.held, id)
		}
		r.poke()
	}
	if a == nil {
		return release, nil
	}
	a.stop()
	select {
	case <-a.done:
		return release, nil
	case <-time.After(10 * time.Second):
		release()
		return nil, errors.New("正在停止下载，请稍后再试")
	}
}

// forget makes a task start with an empty record and at once.
func (r *Runner) forget(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.states, id)
	delete(r.due, id)
	os.Remove(stateFile(r.tasks.data, id))
}

// Add saves a new task.
func (r *Runner) Add(t Task) error {
	t.ID, t.Paused, t.Note = newID(), false, ""
	if err := r.valid(&t); err != nil {
		return err
	}
	if err := r.tasks.Put(t); err != nil {
		return err
	}
	r.poke()
	return nil
}

func (r *Runner) valid(t *Task) error {
	list, err := r.drives.store.List()
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(list, func(d Drive) bool { return d.ID == t.Drive }) {
		return errNoDrive
	}
	return t.check()
}

// Edit changes a task. With another source or folder it starts afresh.
func (r *Runner) Edit(id string, t Task) error {
	old, err := r.tasks.Find(id)
	if err != nil {
		return err
	}
	t.ID, t.Paused, t.Note = id, old.Paused, old.Note
	if err := r.valid(&t); err != nil {
		return err
	}
	// Before stopping the download: a refused change leaves it alone.
	list, err := r.tasks.List()
	if err != nil {
		return err
	}
	if err := overlap(list, t); err != nil {
		return err
	}
	release, err := r.hold(id)
	if err != nil {
		return err
	}
	defer release()
	if err := r.tasks.Put(t); err != nil {
		return err
	}
	if !t.sameFiles(old) {
		r.forget(id)
	}
	r.again(id)
	return nil
}

// again makes a task due now.
func (r *Runner) again(id string) {
	r.mu.Lock()
	delete(r.due, id)
	r.mu.Unlock()
	r.poke()
}

// Pause stops or continues a task.
func (r *Runner) Pause(id string, paused bool) error {
	err := r.tasks.Change(func(list []Task) ([]Task, error) {
		i := slices.IndexFunc(list, func(t Task) bool { return t.ID == id })
		if i < 0 {
			return nil, errNoTask
		}
		list[i].Paused, list[i].Note = paused, ""
		return list, nil
	})
	if err != nil {
		return err
	}
	if paused {
		r.mu.Lock()
		if a := r.active[id]; a != nil {
			a.stop()
		}
		r.mu.Unlock()
		return nil
	}
	r.again(id)
	return nil
}

// Check makes a task due now.
func (r *Runner) Check(id string) error {
	t, err := r.tasks.Find(id)
	if err != nil {
		return err
	}
	if t.Paused {
		return errors.New("任务已暂停，请先继续")
	}
	r.again(id)
	return nil
}

// Remove deletes the tasks for which match is true.
func (r *Runner) Remove(match func(Task) bool) (int, error) {
	list, err := r.tasks.List()
	if err != nil {
		return 0, err
	}
	for _, t := range list {
		if match(t) {
			release, err := r.hold(t.ID)
			if err != nil {
				return 0, err
			}
			defer release()
			os.RemoveAll(filepath.Join(t.Local, partDir))
		}
	}
	n, err := r.tasks.Remove(match)
	r.poke()
	return n, err
}

// replaced follows a drive whose account was changed. If it may now show
// other files, its tasks wait for the user to look at them.
func (r *Runner) replaced(old, id string, moved bool) {
	list, err := r.tasks.List()
	if err != nil {
		return
	}
	list = slices.DeleteFunc(list, func(t Task) bool { return t.Drive != old })
	if len(list) == 0 {
		return
	}
	for _, t := range list {
		release, err := r.hold(t.ID)
		if err != nil {
			continue // it ends by itself and then finds the new ID
		}
		defer release()
		if moved && t.Mirror {
			// An empty record takes nothing away.
			r.forget(t.ID)
		}
		defer r.again(t.ID)
	}
	r.tasks.Change(func(list []Task) ([]Task, error) {
		for i := range list {
			if list[i].Drive == old {
				list[i].Drive = id
				if moved {
					list[i].Paused, list[i].Note = true, "网盘的账号或起始目录改过，请核对网盘目录后继续"
				}
			}
		}
		return list, nil
	})
}

// shownTask is a task with what it is doing.
type shownTask struct {
	Task
	DriveName string    `json:"driveName"`
	Last      result    `json:"last"`
	Now       *progress `json:"now,omitempty"`
}

// Shown lists the tasks for the settings page and the command line.
func (r *Runner) Shown() ([]shownTask, error) {
	list, err := r.tasks.List()
	if err != nil {
		return nil, err
	}
	drives, err := r.drives.store.List()
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []shownTask{}
	for _, t := range list {
		x := shownTask{Task: t}
		for _, d := range drives {
			if d.ID == t.Drive {
				x.DriveName = d.Name
			}
		}
		st := r.state(t.ID)
		st.mu.Lock()
		x.Last = st.Last
		st.mu.Unlock()
		if a := r.active[t.ID]; a != nil {
			x.Now = a.progress()
		} else if !t.Paused && !time.Now().Before(r.due[t.ID].at) {
			x.Now = &progress{Phase: "scan"} // about to start
		}
		out = append(out, x)
	}
	return out, nil
}
