package main

import (
	"errors"
	"net/url"
	"slices"
	"strings"
)

// shell can be chosen for a session.
type shell struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	path string
	args []string
	env  []string
	// opaque: what runs inside cannot be seen from here (WSL).
	opaque bool
	// host: ssh to a server; slot tells its terminals apart.
	host *Host
	slot int
}

var proxyNames = []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"}

const hostNoProxy = "localhost,127.0.0.1,::1"

func lookup(env []string, name string) string {
	for i := len(env) - 1; i >= 0; i-- {
		if k, v, _ := strings.Cut(env[i], "="); k == name || foldEnv && strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

// without removes variables; names are compared without case.
func without(env []string, names ...string) []string {
	return slices.DeleteFunc(slices.Clone(env), func(kv string) bool {
		k, _, _ := strings.Cut(kv, "=")
		return slices.ContainsFunc(names, func(n string) bool { return strings.EqualFold(k, n) })
	})
}

// with sets variables.
func with(env []string, list ...string) []string {
	for _, kv := range list {
		k, _, _ := strings.Cut(kv, "=")
		env = slices.DeleteFunc(env, func(o string) bool {
			n, _, _ := strings.Cut(o, "=")
			return n == k || foldEnv && strings.EqualFold(n, k)
		})
		env = append(env, kv)
	}
	return env
}

// hostProxy returns the client's proxy, which the device program puts into
// the environment, and the environment without it. Variables the user has
// set are not taken for it.
func hostProxy(env []string) (string, []string) {
	p := lookup(env, "HTTP_PROXY")
	if p == "" || p != lookup(env, "HTTPS_PROXY") || lookup(env, "NO_PROXY") != hostNoProxy {
		return "", env
	}
	return p, without(env, proxyNames...)
}

// environment is what a shell starts with.
func environment(env []string, sh shell, proxy string) []string {
	env = slices.DeleteFunc(slices.Clone(env), func(kv string) bool {
		return strings.HasPrefix(strings.ToUpper(kv), "ANYPATH_")
	})
	env = without(env, "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "NO_COLOR", "FAKE_BROWSER")
	env = with(env, "TERM=xterm-256color", "COLORTERM=truecolor", "TERM_PROGRAM=AnyPath")
	env = with(env, sh.env...)
	if proxy != "" {
		env = without(env, proxyNames...)
		for _, k := range proxyNames {
			v := proxy
			if k == "NO_PROXY" {
				v = hostNoProxy
			}
			env = append(env, k+"="+v)
			if !foldEnv {
				env = append(env, strings.ToLower(k)+"="+v)
			}
		}
		if sh.opaque {
			env = with(env, "WSLENV="+strings.Join(append(proxyNames, "TERM_PROGRAM"), ":"))
		}
	}
	return env
}

// proxyAddress reads what the user entered; "" stays "".
func proxyAddress(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	if !strings.Contains(s, "://") {
		s = "http://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Port() == "" || u.Hostname() == "" || u.Path != "" && u.Path != "/" || u.RawQuery != "" || strings.ContainsFunc(s, func(r rune) bool { return r <= ' ' }) ||
		!slices.Contains([]string{"http", "https", "socks5", "socks5h"}, u.Scheme) {
		return "", errors.New("代理地址无效，例如 127.0.0.1:7890 或 socks5://127.0.0.1:1080")
	}
	return strings.TrimSuffix(s, "/"), nil
}
