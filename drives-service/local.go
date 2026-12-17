package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/rclone/rclone/fs"
)

// shown is a drive as its own computer sees it: without secrets.
type shown struct {
	ID      string            `json:"id"`
	Name    string            `json:"name"`
	Type    string            `json:"type"`
	Mode    string            `json:"mode"`
	Direct  bool              `json:"direct"`
	Root    string            `json:"root"`
	Options map[string]string `json:"options"`
	Error   string            `json:"error,omitempty"`
}

// Shown lists the drives for the view and the command line of this machine.
func (s *Service) Shown() ([]shown, error) {
	list, err := s.drives.store.List()
	if err != nil {
		return nil, err
	}
	out := []shown{}
	for _, d := range list {
		x := shown{ID: d.ID, Name: d.Name, Type: d.Type, Mode: d.Mode, Direct: d.Direct, Options: map[string]string{}}
		_, o, err := s.drives.store.Options(d.ID)
		if err != nil {
			x.Error = err.Error()
		} else {
			x.Root = o[rootKey]
			for _, f := range kinds[d.Type].fields {
				if !f.secret && o[f.key] != "" {
					x.Options[f.key] = o[f.key]
				}
			}
			s.mu.Lock()
			x.Error = s.failed[d.ID]
			s.mu.Unlock()
		}
		out = append(out, x)
	}
	return out, nil
}

// local is the settings channel. The device program forwards only the
// shell's requests here; nothing from the network reaches it.
func (s *Service) local(w http.ResponseWriter, r *http.Request, rest string) {
	if s.downloads(w, r, rest) {
		return
	}
	id, one := strings.CutPrefix(rest, "drives/")
	if rest != "drives" && (!one || id == "") {
		fail(w, 404, "not found")
		return
	}
	var req request
	if r.Method == "POST" || r.Method == "PUT" {
		if json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req) != nil {
			fail(w, 400, "参数无效")
			return
		}
	}
	var err error
	code := 200
	switch {
	case !one && r.Method == "GET":
	case !one && r.Method == "POST":
		code = 201
		err = s.drives.Put(r.Context(), "", req)
	case one && r.Method == "PUT" && req.Options == nil:
		err = s.drives.store.Edit(id, req.Name, req.Mode)
	case one && r.Method == "PUT":
		err = s.drives.Put(r.Context(), id, req)
	case one && r.Method == "DELETE":
		if err = s.removeDrive(id); err == nil {
			s.drives.Close(id)
		}
	default:
		fail(w, 405, "method not allowed")
		return
	}
	var bad *driveError
	switch {
	case errors.As(err, &bad):
		fail(w, http.StatusFailedDependency, err.Error())
		return
	case errors.Is(err, errNoDrive):
		fail(w, 404, err.Error())
		return
	case err != nil:
		fail(w, 400, err.Error())
		return
	}
	list, err := s.Shown()
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, code, map[string]any{"key": s.key, "proxied": s.drives.proxied, "drives": list})
}

// removeDrive also ends the downloads from it.
func (s *Service) removeDrive(id string) error {
	if _, err := s.runner.Remove(func(t Task) bool { return t.Drive == id }); err != nil {
		return err
	}
	return s.drives.store.Remove(id)
}

// downloads answers the settings of automatic downloads and reports whether
// rest belongs to them:
//
//	GET, POST      downloads
//	PUT, DELETE    downloads/<id>
//	POST           downloads/<id>/check, /pause, /resume
//	POST           folders        {"drive", "path"} → {"folders"}
//	GET            trash
//	POST           trash/restore  {"task", "id"}
func (s *Service) downloads(w http.ResponseWriter, r *http.Request, rest string) bool {
	parts := strings.Split(rest, "/")
	if parts[0] != "downloads" && parts[0] != "folders" && parts[0] != "trash" {
		return false
	}
	body := io.LimitReader(r.Body, 1<<20)
	var task Task
	var err error
	switch route := r.Method + " " + parts[0]; {
	case route == "POST folders" && len(parts) == 1:
		s.folders(w, r)
		return true
	case parts[0] == "trash":
		s.trash(w, r, rest)
		return true
	case route == "GET downloads" && len(parts) == 1:
	case route == "POST downloads" && len(parts) == 1:
		if err = json.NewDecoder(body).Decode(&task); err != nil {
			err = errors.New("参数无效")
		} else {
			err = s.runner.Add(task)
		}
	case route == "PUT downloads" && len(parts) == 2:
		if err = json.NewDecoder(body).Decode(&task); err != nil {
			err = errors.New("参数无效")
		} else {
			err = s.runner.Edit(parts[1], task)
		}
	case route == "DELETE downloads" && len(parts) == 2:
		var n int
		if n, err = s.runner.Remove(func(t Task) bool { return t.ID == parts[1] }); err == nil && n == 0 {
			err = errNoTask
		}
	case route == "POST downloads" && len(parts) == 3 && parts[2] == "check":
		err = s.runner.Check(parts[1])
	case route == "POST downloads" && len(parts) == 3 && (parts[2] == "pause" || parts[2] == "resume"):
		err = s.runner.Pause(parts[1], parts[2] == "pause")
	default:
		fail(w, 404, "not found")
		return true
	}
	if err != nil {
		code := 400
		if errors.Is(err, errNoTask) {
			code = 404
		}
		fail(w, code, err.Error())
		return true
	}
	list, err := s.runner.Shown()
	if err != nil {
		fail(w, 500, err.Error())
		return true
	}
	writeJSON(w, 200, map[string]any{"downloads": list})
	return true
}

// folders lists the folders below one of a drive, to choose from.
func (s *Service) folders(w http.ResponseWriter, r *http.Request) {
	var q struct{ Drive, Path string }
	dir, ok := "", false
	if json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&q) == nil {
		dir, ok = inside(q.Path)
	}
	if !ok {
		fail(w, 400, "参数无效")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), readLimit)
	defer cancel()
	f, err := s.drives.Fs(ctx, q.Drive)
	var entries fs.DirEntries
	if err == nil {
		entries, err = f.List(ctx, dir)
	}
	if err != nil {
		fail(w, status(err), reason(err))
		return
	}
	out := []string{}
	entries.ForDir(func(d fs.Directory) { out = append(out, path.Base(d.Remote())) })
	slices.Sort(out)
	writeJSON(w, 200, map[string]any{"folders": out})
}

func (s *Service) trash(w http.ResponseWriter, r *http.Request, rest string) {
	tasks, err := s.runner.tasks.List()
	if err == nil && r.Method == "POST" && rest == "trash/restore" {
		var q struct{ Task, ID string }
		err = errNoTask
		if json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&q) == nil {
			if i := slices.IndexFunc(tasks, func(t Task) bool { return t.ID == q.Task }); i >= 0 {
				err = restore(tasks[i].Local, q.ID)
			}
		}
	} else if r.Method != "GET" || rest != "trash" {
		fail(w, 404, "not found")
		return
	}
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"trash": trash(tasks)})
}
