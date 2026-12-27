// Command terminal-service is the program of the official native plugin 终端
// (org.anypath.business.terminal). The AnyPath device program starts it with
// ANYPATH_DATA, ANYPATH_LISTEN and ANYPATH_TOKEN; it runs shells and serves
// /local/ to the plugin's view on this computer, and nothing to others.
//
// Needs and trade-offs: openspec/changes/terminal-plugin in the main
// repository. `terminal licenses` prints the licenses of what it contains.
package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

//go:embed licenses.txt
var licenses string

var output sync.Mutex

// notify asks the host for a system notification: a line on standard output.
func notify(id string, title, body bilingual) {
	b, _ := json.Marshal(map[string]any{"notify": map[string]any{"id": id, "title": clip(title.zh, 64), "body": clip(body.zh, 256),
		"en": map[string]string{"title": clip(title.en, 64), "body": clip(body.en, 256)}}})
	output.Lock()
	defer output.Unlock()
	fmt.Println(string(b))
}

// clip shortens s to n characters.
func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "licenses" {
		fmt.Print(licenses)
		return
	}
	data, token := os.Getenv("ANYPATH_DATA"), os.Getenv("ANYPATH_TOKEN")
	if !filepath.IsAbs(data) || token == "" {
		fmt.Fprintln(os.Stderr, "请通过 AnyPath 运行")
		os.Exit(2)
	}
	s := NewService(data, token, os.Environ(), notify)
	ln, err := net.Listen("tcp", os.Getenv("ANYPATH_LISTEN"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(ln.Addr().String())
	// The device program interrupts plugins it stops; shells are told, too.
	go func() {
		c := make(chan os.Signal, 1)
		signal.Notify(c, os.Interrupt, syscall.SIGTERM)
		<-c
		s.Stop()
		os.Exit(0)
	}()
	(&http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}).Serve(ln)
}
