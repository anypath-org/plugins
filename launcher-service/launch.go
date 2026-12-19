package main

import (
	"strings"
)

// proxyEnv is what command line tools and Node read.
func proxyEnv(proxy string) []string {
	var env []string
	for _, kv := range [][2]string{{"HTTP_PROXY", proxy}, {"HTTPS_PROXY", proxy}, {"ALL_PROXY", proxy}, {"NO_PROXY", "localhost,127.0.0.1,::1"}} {
		env = append(env, kv[0]+"="+kv[1], strings.ToLower(kv[0])+"="+kv[1])
	}
	return env
}

// proxyFlag is what Chromium and Electron read; they ignore the environment.
func proxyFlag(proxy string) string {
	return "--proxy-server=" + proxy
}

// splitArgs splits a command line on spaces, keeping double-quoted parts
// together.
func splitArgs(s string) []string {
	var out []string
	var cur strings.Builder
	quoted, has := false, false
	for _, r := range s {
		switch {
		case r == '"':
			quoted, has = !quoted, true
		case (r == ' ' || r == '\t') && !quoted:
			if has {
				out = append(out, cur.String())
				cur.Reset()
				has = false
			}
		default:
			cur.WriteRune(r)
			has = true
		}
	}
	if has {
		out = append(out, cur.String())
	}
	return out
}

// proxied reports whether a running application already uses flag: one of
// its main processes (helpers carry --type=) has it on the command line.
func proxied(lines []string, flag string) bool {
	for _, line := range lines {
		if strings.Contains(line, " --type=") {
			continue
		}
		for _, word := range strings.FieldsFunc(line, func(r rune) bool { return r == ' ' || r == '"' || r == '\t' }) {
			if word == flag {
				return true
			}
		}
	}
	return false
}

// Found is an application installed on this machine.
type Found struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Args string `json:"args,omitempty"`
	// Flag: it looks like Chromium or Electron.
	Flag bool `json:"flag"`
}

// System is what differs between Windows and macOS.
type System interface {
	// Installed lists applications to choose from.
	Installed() ([]Found, error)
	// Chromium reports whether an application needs --proxy-server.
	Chromium(path, args string) bool
	// Running returns the command lines of an application's processes.
	Running(a App) ([]string, error)
	// Quit asks a running application to exit.
	Quit(a App) error
	// Start runs the application with the proxy. data is the plugin's
	// directory, for files a start needs.
	Start(a App, proxy, data string) error
	// Shortcut puts a shortcut on the desktop that runs
	// `launcher run <id>` and returns its path.
	Shortcut(a App, launcher string) (string, error)
	// Icon is the application's icon as a PNG, for the list in the view.
	Icon(a App) ([]byte, error)
	// Unshortcut removes a shortcut made by Shortcut.
	Unshortcut(path string) error
	// Alert and Confirm talk to the user when no view is open.
	Alert(text string)
	Confirm(text, ok string) bool
}
