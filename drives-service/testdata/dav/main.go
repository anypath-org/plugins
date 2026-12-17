// Command dav serves a folder over WebDAV for the browser tests, with the
// account test/testpw.
package main

import (
	"fmt"
	"net"
	"net/http"
	"os"

	"golang.org/x/net/webdav"
)

func main() {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	fmt.Println(ln.Addr())
	h := &webdav.Handler{FileSystem: webdav.Dir(os.Args[1]), LockSystem: webdav.NewMemLS()}
	http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, _ := r.BasicAuth(); u != "test" || p != "testpw" {
			w.WriteHeader(401)
			return
		}
		h.ServeHTTP(w, r)
	}))
}
