//go:build fake

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"

	"anypath.org/plugins/domains-service/fakenet"
)

// For the browser tests only (../domains/local.test.mjs): the network is
// fakenet. A line on standard input changes it, and is answered on standard
// output with what was asked and opened so far.
func init() {
	n := &fakenet.Net{}
	transport = func() http.RoundTripper { return n }
	dialWhois = n.Dial
	whoisGap = 20 * time.Millisecond
	opened := []string{}
	open = func(address string) error { n.Set(func() { opened = append(opened, address) }); return nil }
	go func() {
		for in := bufio.NewScanner(os.Stdin); in.Scan(); {
			n.Set(func() { json.Unmarshal(in.Bytes(), n) })
			asked := n.Log()
			n.Set(func() {
				b, _ := json.Marshal(map[string]any{"asked": asked, "opened": opened})
				fmt.Println(string(b))
			})
		}
	}()
}
