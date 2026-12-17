// Command drives-service is the program of the official native plugin 网盘
// (org.anypath.business.drives). The AnyPath device program starts it with
// ANYPATH_DATA, ANYPATH_LISTEN and ANYPATH_TOKEN; it serves the drives added
// on this computer as the device service "drives" and their settings on
// /local/. With arguments it is the command line of
// `anypath-agent plugin exec`:
//
//	list
//	add [--rw] [--direct] 名称 类型 [选项=值…]   (passwords are read from standard input)
//	mode 名称 ro|rw
//	remove 名称
//	licenses                                  (of the software it contains)
package main

import (
	"bufio"
	"context"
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

	"golang.org/x/term"
)

func main() {
	data := os.Getenv("ANYPATH_DATA")
	if !filepath.IsAbs(data) {
		fmt.Fprintln(os.Stderr, "请通过 AnyPath 设备程序运行：anypath-agent plugin exec org.anypath.business.drives …")
		os.Exit(2)
	}
	token := os.Getenv("ANYPATH_TOKEN")
	drives, err := NewDrives(NewStore(data), takeProxy())
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	s := NewService(drives, token)
	if len(os.Args) > 1 {
		if err := command(s, os.Args[1:], os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if token == "" {
		fmt.Fprintln(os.Stderr, "缺少 ANYPATH_TOKEN")
		os.Exit(2)
	}
	ln, err := net.Listen("tcp", os.Getenv("ANYPATH_LISTEN"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(ln.Addr().String())
	go func() {
		for {
			s.uploads.Clean(time.Now())
			time.Sleep(time.Hour)
		}
	}()
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}
	srv.Serve(ln)
}

//go:embed licenses.txt
var licenses string

const usage = `用法：
  list
  add [--rw] [--direct] 名称 类型 [选项=值…]
  mode 名称 ro|rw
  remove 名称
  licenses
类型与选项（密码不写在命令里，按提示输入；root 为起始目录，可省略）：
  pikpak  user
  s3      provider endpoint region access_key_id
  smb     host port user domain
  webdav  url vendor user`

func command(s *Service, args []string, in io.Reader, out io.Writer) error {
	store := s.drives.store
	find := func(name string) (Drive, error) {
		d, ok := store.Find(name)
		if !ok {
			return d, errNoDrive
		}
		return d, nil
	}
	switch {
	case len(args) == 1 && args[0] == "list":
		list, err := s.Shown()
		if err != nil {
			return err
		}
		if len(list) == 0 {
			fmt.Fprintln(out, "尚未添加网盘")
		}
		for _, d := range list {
			mode := "只读"
			if d.Mode == "rw" {
				mode = "读写"
			}
			line := []string{d.Name, kinds[d.Type].label, mode}
			if d.Root != "" {
				line = append(line, d.Root)
			}
			if d.Error != "" {
				line = append(line, d.Error)
			}
			fmt.Fprintln(out, strings.Join(line, "\t"))
		}
		return nil
	case len(args) == 1 && args[0] == "licenses":
		_, err := io.WriteString(out, licenses)
		return err
	case args[0] == "add":
		r := request{Mode: "ro", Options: map[string]string{}}
		rest := []string{}
		for _, a := range args[1:] {
			switch key, value, pair := strings.Cut(a, "="); {
			case a == "--rw":
				r.Mode = "rw"
			case a == "--direct":
				r.Direct = true
			case pair && len(rest) == 2 && key == "root":
				r.Root = value
			case pair && len(rest) == 2:
				r.Options[key] = value
			default:
				rest = append(rest, a)
			}
		}
		if len(rest) != 2 {
			return errors.New(usage)
		}
		r.Name, r.Type = rest[0], rest[1]
		k, ok := kinds[r.Type]
		if !ok {
			return errors.New(usage)
		}
		allowed := map[string]bool{}
		lines := bufio.NewReader(in)
		for _, f := range k.fields {
			if !f.secret {
				allowed[f.key] = true
				continue
			}
			fmt.Fprint(out, f.label+"：")
			var line string
			var err error
			if t, ok := in.(*os.File); ok && term.IsTerminal(int(t.Fd())) {
				var b []byte
				b, err = term.ReadPassword(int(t.Fd()))
				line = string(b)
			} else if line, err = lines.ReadString('\n'); line != "" {
				err = nil
			}
			if err != nil {
				return errors.New("没有读到" + f.label)
			}
			r.Options[f.key] = strings.TrimRight(line, "\r\n")
			allowed[f.key] = true
			fmt.Fprintln(out)
		}
		for key := range r.Options {
			if !allowed[key] {
				return errors.New("不支持的选项：" + key)
			}
		}
		fmt.Fprintln(out, "正在连接…")
		if err := s.drives.Put(context.Background(), "", r); err != nil {
			return err
		}
		fmt.Fprintln(out, "已添加，正在运行的插件程序会立即生效")
		return nil
	case len(args) == 3 && args[0] == "mode":
		d, err := find(args[1])
		if err != nil {
			return err
		}
		return store.Edit(d.ID, d.Name, args[2])
	case len(args) == 2 && args[0] == "remove":
		d, err := find(args[1])
		if err != nil {
			return err
		}
		if err := store.Remove(d.ID); err != nil {
			return err
		}
		fmt.Fprintln(out, "已移除，网盘中的文件不受影响")
		return nil
	}
	return errors.New(usage)
}
