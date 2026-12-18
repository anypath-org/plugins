package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

// localSync is /local/sync for the settings view:
//
//	GET    sync                 {"peers": bool, "tasks": [SyncView]}
//	POST   sync                 {device, deviceName, share, path, local} → SyncTask
//	POST   sync/<id>/pause|resume|check
//	POST   sync/<id>/resolve    {path, use: "remote"|"local"}
//	DELETE sync/<id>
func (s *Service) localSync(w http.ResponseWriter, r *http.Request, rest string) {
	m := s.syncs
	answer := func(err error) {
		switch {
		case err == nil:
			writeJSON(w, 200, map[string]bool{"ok": true})
		case errors.Is(err, errNoTask):
			fail(w, 404, err.Error())
		default:
			fail(w, 400, err.Error())
		}
	}
	if rest == "" {
		switch r.Method {
		case "GET":
			writeJSON(w, 200, map[string]any{"peers": m.peers != "", "tasks": m.List()})
		case "POST":
			var t SyncTask
			if json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&t) != nil {
				fail(w, 400, "参数无效")
				return
			}
			t, err := m.Add(t)
			if err != nil {
				fail(w, 400, err.Error())
				return
			}
			writeJSON(w, 200, t)
		default:
			fail(w, 405, "method not allowed")
		}
		return
	}
	id, op, _ := strings.Cut(rest, "/")
	if _, ok := m.find(id); !ok {
		fail(w, 404, errNoTask.Error())
		return
	}
	switch {
	case op == "" && r.Method == "DELETE":
		answer(m.Remove(id))
	case r.Method != "POST":
		fail(w, 405, "method not allowed")
	case op == "pause" || op == "resume":
		answer(m.Pause(id, op == "pause"))
	case op == "check":
		answer(m.Check(id))
	case op == "resolve":
		var req struct{ Path, Use string }
		if json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req) != nil {
			fail(w, 400, "参数无效")
			return
		}
		err := m.Resolve(id, req.Path, req.Use)
		if errors.Is(err, errNoConflict) {
			fail(w, 400, err.Error())
			return
		}
		answer(err)
	default:
		fail(w, 404, "not found")
	}
}
