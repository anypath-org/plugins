// Command files-service is the program of the official native plugin 文件
// (org.anypath.business.files, formerly 文件服务
// org.anypath.business.fileservice). The AnyPath device program starts it
// with ANYPATH_DATA, ANYPATH_LISTEN and ANYPATH_TOKEN; it serves shared
// folders as the device service "files" and its settings on /local/.
// With arguments it is the command line of `anypath-agent plugin exec`:
//
//	share list
//	share add [--rw] 名称 路径
//	share remove 名称
//	share mode 名称 ro|rw
//	trash list
//	trash restore 编号
//	sync list | sync add 设备ID 共享[/路径] 本机文件夹 | sync pause|resume|remove 编号
package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func main() {
	data := os.Getenv("ANYPATH_DATA")
	if !filepath.IsAbs(data) {
		fmt.Fprintln(os.Stderr, "请通过 AnyPath 设备程序运行：anypath-agent plugin exec org.anypath.business.files …")
		os.Exit(2)
	}
	s := NewService(data, os.Getenv("ANYPATH_TOKEN"))
	if err := s.store.ImportLegacy(os.Getenv("ANYPATH_LEGACY_SHARES")); err != nil {
		fmt.Fprintln(os.Stderr, "未能导入旧共享：", err)
	}
	if len(os.Args) > 1 {
		if err := command(s, os.Args[1:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if s.token == "" {
		fmt.Fprintln(os.Stderr, "缺少 ANYPATH_TOKEN")
		os.Exit(2)
	}
	ln, err := net.Listen("tcp", os.Getenv("ANYPATH_LISTEN"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(ln.Addr().String())
	s.syncs.peers, s.syncs.token = os.Getenv("ANYPATH_PEERS"), os.Getenv("ANYPATH_PEERS_TOKEN")
	s.syncs.Start()
	go func() {
		for {
			s.Clean()
			time.Sleep(24 * time.Hour)
		}
	}()
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}
	srv.Serve(ln)
}

const usage = "用法：share list | share add [--rw] 名称 路径 | share remove 名称 | share mode 名称 ro|rw | trash list | trash restore 编号 | sync list|add|pause|resume|remove"

func command(s *Service, args []string, out io.Writer) error {
	if len(args) > 0 && args[0] == "sync" {
		return syncCommand(s.syncs, args[1:], out)
	}
	list := s.store.List()
	find := func(name string) int {
		for i, sh := range list {
			if sh.Name == name {
				return i
			}
		}
		return -1
	}
	switch {
	case len(args) == 2 && args[0] == "share" && args[1] == "list", len(args) == 1 && args[0] == "share":
		if len(list) == 0 {
			fmt.Fprintln(out, "尚未共享任何目录")
		}
		for _, sh := range list {
			mode := "只读"
			if sh.Mode == "rw" {
				mode = "读写"
			}
			fmt.Fprintf(out, "%s\t%s\t%s\n", sh.Name, mode, sh.Path)
		}
		return nil
	case len(args) >= 4 && args[0] == "share" && args[1] == "add":
		mode, rest := "ro", args[2:]
		if rest[0] == "--rw" || rest[0] == "-rw" {
			mode, rest = "rw", rest[1:]
		}
		if len(rest) != 2 {
			return errors.New(usage)
		}
		path, err := filepath.Abs(rest[1])
		if err != nil {
			return err
		}
		if find(rest[0]) >= 0 {
			return errors.New("共享名称重复")
		}
		if err := s.store.Save(append(list, Share{Name: rest[0], Path: path, Mode: mode})); err != nil {
			return err
		}
		fmt.Fprintln(out, "已添加，正在运行的插件程序会立即生效")
		return nil
	case len(args) == 3 && args[0] == "share" && args[1] == "remove":
		i := find(args[2])
		if i < 0 {
			return errors.New("没有这个共享")
		}
		if err := s.store.Save(append(list[:i], list[i+1:]...)); err != nil {
			return err
		}
		fmt.Fprintln(out, "已移除共享，目录中的文件不受影响")
		return nil
	case len(args) == 4 && args[0] == "share" && args[1] == "mode" && (args[3] == "ro" || args[3] == "rw"):
		i := find(args[2])
		if i < 0 {
			return errors.New("没有这个共享")
		}
		list[i].Mode = args[3]
		return s.store.Save(list)
	case len(args) == 2 && args[0] == "trash" && args[1] == "list":
		items := s.Trash()
		if len(items) == 0 {
			fmt.Fprintln(out, "回收站为空")
		}
		for _, it := range items {
			fmt.Fprintf(out, "%s\t%s/%s\t%s\n", it.ID, it.Share, it.Path, time.UnixMilli(it.Deleted).Format("2006-01-02 15:04"))
		}
		return nil
	case len(args) == 3 && args[0] == "trash" && args[1] == "restore":
		if err := s.Restore(args[2]); err != nil {
			return err
		}
		fmt.Fprintln(out, "已还原")
		return nil
	}
	return errors.New(usage)
}
