// Command forward-service is the program of the official native plugin
// 端口转发 (org.anypath.business.forward). The AnyPath device program starts
// it with ANYPATH_DATA, ANYPATH_LISTEN and ANYPATH_TOKEN. It lets the
// account's other devices use the TCP ports this computer opened to them
// (device service "forward"), and offers theirs on 127.0.0.1 here.
// With arguments it is the command line of `anypath-agent plugin exec`:
//
//	list
//	open [--http|--https] [主机:]端口 [名称]
//	close 编号
//
// Protocol and trade-offs: openspec/changes/forward-plugin in the main
// repository. `forward licenses` prints the licenses of its software.
package main

import (
	_ "embed"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

//go:embed licenses.txt
var licenses string

func main() {
	if len(os.Args) == 2 && os.Args[1] == "licenses" {
		fmt.Print(licenses)
		return
	}
	data := os.Getenv("ANYPATH_DATA")
	if !filepath.IsAbs(data) {
		fmt.Fprintln(os.Stderr, say("请通过 AnyPath 设备程序运行：anypath-agent plugin exec org.anypath.business.forward …"))
		os.Exit(2)
	}
	if len(os.Args) > 1 {
		if err := command(NewStore(data), os.Args[1:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, say(err.Error()))
			os.Exit(1)
		}
		return
	}
	token := os.Getenv("ANYPATH_TOKEN")
	if token == "" {
		fmt.Fprintln(os.Stderr, say("缺少 ANYPATH_TOKEN"))
		os.Exit(2)
	}
	ln, err := net.Listen("tcp", os.Getenv("ANYPATH_LISTEN"))
	if err != nil {
		fmt.Fprintln(os.Stderr, say(err.Error()))
		os.Exit(1)
	}
	fmt.Println(ln.Addr().String())
	s := NewService(data, token, os.Getenv("ANYPATH_PEERS"), os.Getenv("ANYPATH_PEERS_TOKEN"))
	(&http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}).Serve(ln)
}

const usage = "用法：list | open [--http|--https] [主机:]端口 [名称] | close 编号"

func command(s *Store, args []string, out io.Writer) error {
	switch {
	case len(args) == 1 && args[0] == "list":
		list, err := s.Offers()
		if err != nil {
			return err
		}
		if len(list) == 0 {
			fmt.Fprintln(out, say("没有开放任何端口"))
		}
		for _, o := range list {
			fmt.Fprintf(out, "%s\t%s\t%s\t%s\n", o.ID, o.Kind, o.Target, o.Name)
		}
		return nil
	case len(args) >= 2 && args[0] == "open":
		o, rest := Offer{Kind: "tcp"}, args[1:]
		if kind, ok := strings.CutPrefix(rest[0], "--"); ok {
			o.Kind, rest = kind, rest[1:]
		}
		if len(rest) < 1 || len(rest) > 2 {
			return errors.New(usage)
		}
		o.Target = rest[0]
		if len(rest) == 2 {
			o.Name = rest[1]
		}
		o, err := s.AddOffer(o)
		if err != nil {
			return err
		}
		fmt.Fprintln(out, say(fmt.Sprintf("已向同账号的其他设备开放 %s（编号 %s），正在运行的插件程序立即生效", o.Target, o.ID)))
		return nil
	case len(args) == 2 && args[0] == "close":
		if err := s.RemoveOffer(args[1]); err != nil {
			return err
		}
		fmt.Fprintln(out, say("已取消开放"))
		return nil
	}
	return errors.New(usage)
}
