// Command launcher-service is the program of the official native plugin
// 代理启动 (org.anypath.business.launcher): it starts applications such as
// Codex or Discord through an HTTP proxy and puts shortcuts on the desktop
// that do the same. Needs and trade-offs: openspec/changes/proxy-launcher
// in the main repository.
//
// The AnyPath device program starts it with ANYPATH_DATA, ANYPATH_LISTEN
// and ANYPATH_TOKEN; it serves its settings on /local/. Desktop shortcuts
// run a copy of it kept in the data directory, without AnyPath:
//
//	launcher run 应用编号
//	launcher list
package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func main() {
	sys := newSystem()
	data := os.Getenv("ANYPATH_DATA")
	if data == "" {
		// A shortcut: this is <data>/bin/launcher.
		if self, err := os.Executable(); err == nil {
			data = filepath.Dir(filepath.Dir(self))
		}
	}
	s, err := NewService(data, os.Getenv("ANYPATH_TOKEN"), sys)
	if !filepath.IsAbs(data) || err != nil {
		if err == nil {
			err = fmt.Errorf("请通过 AnyPath 运行")
		}
		exit(sys, len(os.Args) > 1, err)
	}
	switch {
	case len(os.Args) == 3 && os.Args[1] == "run":
		s.Run(os.Args[2])
		return
	case len(os.Args) == 2 && os.Args[1] == "list":
		for _, a := range s.store.Apps() {
			fmt.Printf("%s\t%s\t%s\n", a.ID, a.Name, a.Path+a.Command)
		}
		return
	case len(os.Args) > 1:
		exit(sys, false, fmt.Errorf("用法：run 应用编号 | list"))
	}
	if s.token == "" {
		exit(sys, false, fmt.Errorf("缺少 ANYPATH_TOKEN"))
	}
	// What the host gives this run; shortcuts use it later.
	seen := os.Getenv("HTTPS_PROXY")
	if seen == "" {
		seen = os.Getenv("HTTP_PROXY")
	}
	if err := s.store.See(seen); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
	if err := s.Install(); err != nil {
		fmt.Fprintln(os.Stderr, say("未能更新快捷方式使用的程序："+err.Error()))
	}
	ln, err := net.Listen("tcp", os.Getenv("ANYPATH_LISTEN"))
	if err != nil {
		exit(sys, false, err)
	}
	fmt.Println(ln.Addr().String())
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}
	srv.Serve(ln)
}

// exit reports an error and stops. From a shortcut nobody reads standard
// error, so it is shown.
func exit(sys System, dialog bool, err error) {
	fmt.Fprintln(os.Stderr, say(err.Error()))
	if dialog {
		sys.Alert(say(err.Error()))
	}
	os.Exit(1)
}
