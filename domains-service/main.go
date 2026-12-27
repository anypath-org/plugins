// Command domains-service is the program of the official native plugin 域名
// (org.anypath.business.domains). The AnyPath device program starts it with
// ANYPATH_DATA, ANYPATH_LISTEN and ANYPATH_TOKEN; it serves /local/ to the
// plugin's view on this computer and publishes nothing to others. Domains go
// from here to their registries only; the price service gets suffixes.
//
// Needs and trade-offs: openspec/changes/domains-plugin in the main repository.
// `domains licenses` prints the licenses of the software it contains.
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
	(&http.Server{Handler: NewService(data, token), ReadHeaderTimeout: 30 * time.Second}).Serve(ln)
}
