//go:build fake

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"
)

// For the browser tests only (../rss/browser.test.mjs): the web is a map
// from address to content, given line by line on standard input. Each line
// is answered with what was asked and opened so far.
func init() {
	var mu sync.Mutex
	pages := map[string]string{}
	seen := struct {
		Asked  []string `json:"asked"`
		Opened []string `json:"opened"`
	}{[]string{}, []string{}}
	proxyFor = func(*http.Request) (*url.URL, error) { return nil, nil }
	resolveIP = func(_ context.Context, host string) ([]netip.Addr, error) {
		if strings.HasSuffix(host, ".lan") {
			return []netip.Addr{netip.MustParseAddr("192.168.1.9")}, nil
		}
		return []netip.Addr{netip.MustParseAddr("192.0.2.1")}, nil
	}
	open = func(address string) error {
		mu.Lock()
		defer mu.Unlock()
		seen.Opened = append(seen.Opened, address)
		return nil
	}
	transport = func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		defer mu.Unlock()
		at := r.URL.String()
		seen.Asked = append(seen.Asked, at)
		body, ok := pages[at]
		status := 200
		if body == "down" {
			return nil, errors.New("down")
		}
		if !ok {
			status = 404
		}
		return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
	}
	go func() {
		in := bufio.NewScanner(os.Stdin)
		in.Buffer(nil, 16<<20)
		for in.Scan() {
			mu.Lock()
			json.Unmarshal(in.Bytes(), &pages)
			b, _ := json.Marshal(seen)
			mu.Unlock()
			fmt.Println(string(b))
		}
	}()
}
