// Command rss-service is the program of the official native plugin RSS 阅读
// (org.anypath.business.rss). The AnyPath device program starts it with
// ANYPATH_DATA, ANYPATH_LISTEN and ANYPATH_TOKEN; it fetches feeds for the
// plugin's view on this computer (/local/) and, as the device service
// "rss", for the account's phones and browsers. What is subscribed and
// read is kept by the views in the account's synced data, not here.
//
// Needs and trade-offs: openspec/changes/rss-plugin in the main repository.
// `rss licenses` prints the licenses of the software it contains.
package main

import (
	_ "embed"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

//go:embed licenses.txt
var licenses string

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
	ln, err := net.Listen("tcp", os.Getenv("ANYPATH_LISTEN"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(ln.Addr().String())
	s := NewService(data, token)
	go s.cache.Run()
	(&http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}).Serve(ln)
}
