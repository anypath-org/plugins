package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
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
		if err = s.drives.store.Remove(id); err == nil {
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
	writeJSON(w, code, map[string]any{"proxied": s.drives.proxied, "drives": list})
}
