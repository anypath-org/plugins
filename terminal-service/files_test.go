package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// box is an SSH server that wants a password, for the system's own ssh.
type box struct {
	port    int
	logins  atomic.Int32
	none    bool // no sftp-server there
	command atomic.Value
	conns   chan net.Conn
}

func newBox(t *testing.T) *box {
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	b := &box{conns: make(chan net.Conn, 50)}
	conf := &ssh.ServerConfig{PasswordCallback: func(_ ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		if string(p) != "s3cret" {
			return nil, errors.New("no")
		}
		b.logins.Add(1)
		return nil, nil
	}}
	conf.AddHostKey(signer)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	b.port = l.Addr().(*net.TCPAddr).Port
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			b.conns <- c
			go b.serve(c, conf)
		}
	}()
	return b
}

func (b *box) serve(c net.Conn, conf *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(c, conf)
	if err != nil {
		return
	}
	go ssh.DiscardRequests(reqs)
	for n := range chans {
		ch, reqs, err := n.Accept()
		if err != nil {
			return
		}
		go func() {
			for q := range reqs {
				q.Reply(true, nil)
				switch q.Type {
				case "shell":
					fmt.Fprint(ch, "welcome$ ")
				case "exec":
					b.command.Store(string(q.Payload[4:]))
					// What an account's start-up files may print.
					fmt.Fprint(ch, "hello from .profile\n")
					if b.none {
						fmt.Fprint(ch, marker+" none\n")
						ch.Close()
						continue
					}
					fmt.Fprint(ch, marker+" \n")
					s, _ := sftp.NewServer(ch)
					go func() { s.Serve(); ch.Close() }()
				}
			}
		}()
	}
}

func (b *box) cut() {
	for {
		select {
		case c := <-b.conns:
			c.Close()
		default:
			return
		}
	}
}

// remote is a path as SFTP has it: /C:/… on Windows.
func remote(p string) string {
	if p = filepath.ToSlash(p); runtime.GOOS == "windows" {
		p = "/" + p
	}
	return p
}

func (r *rig) box(b *box) *screen {
	r.t.Helper()
	if _, _, err := sshCommand(nil); err != nil {
		r.t.Skip(err)
	}
	home := r.t.TempDir()
	// Its own known_hosts: nothing of the user's is touched.
	conf := filepath.Join(home, "config")
	known := filepath.ToSlash(filepath.Join(home, "known"))
	os.WriteFile(conf, []byte("Host *\nStrictHostKeyChecking accept-new\nPreferredAuthentications password\nUserKnownHostsFile \""+known+"\"\n"), 0600)
	testOptions = []string{"-F", conf}
	r.t.Cleanup(func() { testOptions = nil })
	s := r.open(obj{"shell": fmt.Sprintf("ssh:me@127.0.0.1:%d", b.port)})
	s.asks = true
	s.until("password:")
	s.say("s3cret\r")
	s.until("welcome$")
	return s
}

// login opens the files of a terminal, answering ssh.
func (s *screen) login(password string) *screen {
	s.r.t.Helper()
	p := &screen{r: s.r, id: s.r.good("files", obj{"id": s.id})["prompt"].(string), asks: true}
	p.until("password:")
	p.say(password + "\r")
	return p
}

func (s *screen) ready() obj {
	s.r.t.Helper()
	var st obj
	eventually(s.r.t, "ready", func() bool {
		st = s.r.good("files-ready", obj{"id": s.id})
		return st["ready"].(bool) || st["error"] != ""
	})
	return st
}

func (r *rig) transfer(id string) transferView {
	_, raw := r.call("transfers", obj{})
	var l struct{ Transfers []transferView }
	json.Unmarshal(raw, &l)
	for _, t := range l.Transfers {
		if t.ID == id {
			return t
		}
	}
	r.t.Fatal("no transfer ", id, string(raw))
	return transferView{}
}

func (r *rig) finished(id string) transferView {
	r.t.Helper()
	eventually(r.t, "finished", func() bool { s := r.transfer(id).State; return s == "done" || s == "failed" })
	return r.transfer(id)
}

func (r *rig) send(s *screen, dir, name string, data []byte, more obj) string {
	r.t.Helper()
	in := obj{"id": s.id, "dir": dir, "name": name, "size": len(data)}
	for k, v := range more {
		in[k] = v
	}
	id := r.good("upload", in)["id"].(string)
	for at := 0; ; {
		n := min(len(data), at+1<<20)
		r.good("upload-part", obj{"transfer": id, "at": at, "data": base64.StdEncoding.EncodeToString(data[at:n])})
		if at = n; at == len(data) {
			return id
		}
	}
}

func TestFiles(t *testing.T) {
	b := newBox(t)
	r := newRig(t)
	s := r.box(b)
	r.bad("files-list", obj{"id": s.id}, "已断开")
	p := s.login("wrong")
	// Asked again by ssh itself.
	p.until("try again")
	// Windows drops what was typed before it asks.
	for end := time.Now().Add(15 * time.Second); strings.Count(p.text, "password:") < 2; p.read() {
		if time.Now().After(end) {
			t.Fatalf("does not ask again: %q", p.text)
		}
	}
	p.say("s3cret\r")
	if st := s.ready(); !st["ready"].(bool) {
		p.read()
		t.Fatalf("%v %q", st, p.text)
	}
	if strings.Contains(p.text, "s3cret") {
		t.Error("password shown")
	}
	dir, save := t.TempDir(), t.TempDir()
	set := defaults()
	set.Save = save
	r.good("settings", obj{"settings": set})
	big := make([]byte, 5<<20+123)
	rand.Read(big)
	at := remote(dir)

	id := r.send(s, at, "大 文件.bin", big, nil)
	if v := r.finished(id); v.State != "done" || v.Moved != int64(len(big)) {
		t.Fatal(v)
	}
	file := filepath.Join(dir, "大 文件.bin")
	if got, _ := os.ReadFile(file); !bytes.Equal(got, big) {
		t.Fatal("other content")
	}
	r.finished(r.send(s, at, "empty", nil, nil))
	if fi, err := os.Stat(filepath.Join(dir, "empty")); err != nil || fi.Size() != 0 {
		t.Fatal(err)
	}
	// Not over one that is there, unless asked to.
	if !r.good("upload", obj{"id": s.id, "dir": at, "name": "empty", "size": 3})["exists"].(bool) {
		t.Fatal("replaces")
	}
	if v := r.finished(r.send(s, at, "empty", []byte("new"), obj{"replace": true})); v.State != "done" {
		t.Fatal(v)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "empty")); string(got) != "new" {
		t.Fatal(string(got))
	}
	os.Mkdir(filepath.Join(dir, "sub"), 0700)
	r.bad("upload", obj{"id": s.id, "dir": at, "name": "sub", "replace": true}, "同名的文件夹")
	r.bad("upload", obj{"id": s.id, "dir": at + "/gone", "name": "x"}, "没有")
	for _, bad := range []string{"", "..", "a/b"} {
		r.bad("upload", obj{"id": s.id, "dir": at, "name": bad}, "无效")
	}

	_, raw := r.call("files-list", obj{"id": s.id, "path": at})
	var l listing
	json.Unmarshal(raw, &l)
	if len(l.Entries) != 3 || !l.Entries[0].Dir || l.Entries[1].Name != "empty" || l.Entries[2].Size != int64(len(big)) {
		t.Fatal(string(raw))
	}
	_, raw = r.call("files-list", obj{"id": s.id, "path": "empty", "dir": at})
	l = listing{}
	if json.Unmarshal(raw, &l); l.File != "empty" || len(l.Entries) != 3 {
		t.Fatal(string(raw))
	}
	r.bad("files-list", obj{"id": s.id, "path": at + "/gone"}, "没有")

	// Twice: the second beside the first.
	for _, want := range []string{"大 文件.bin", "大 文件 (1).bin"} {
		v := r.finished(r.good("download", obj{"id": s.id, "path": at + "/大 文件.bin"})["id"].(string))
		if v.State != "done" || v.To != filepath.Join(save, want) {
			t.Fatal(v)
		}
		if got, _ := os.ReadFile(v.To); !bytes.Equal(got, big) {
			t.Fatal("other content")
		}
	}
	r.bad("download", obj{"id": s.id, "path": at + "/sub"}, "只能下载文件")
	if n := b.logins.Load(); n != 2 { // the terminal and its files
		t.Error("logged in ", n)
	}

	// Cancelled, or left by the view: nothing stays behind.
	c := r.good("upload", obj{"id": s.id, "dir": at, "name": "c", "size": 9})["id"].(string)
	r.good("transfer-cancel", obj{"transfer": c})
	if v := r.finished(c); v.Error != "已取消" {
		t.Fatal(v)
	}
	staleTime = 200 * time.Millisecond
	c = r.good("upload", obj{"id": s.id, "dir": at, "name": "c", "size": 9})["id"].(string)
	if v := r.finished(c); !strings.Contains(v.Error, "离开了") {
		t.Fatal(v)
	}
	staleTime = time.Minute
	if list, _ := os.ReadDir(r.parts); len(list) != 0 {
		t.Error(list)
	}
	if list, _ := os.ReadDir(dir); len(list) != 3 {
		t.Error(list)
	}

	// The connection breaks; opened again, it asks again.
	b.cut()
	eventually(t, "noticed", func() bool { code, _ := r.call("files-list", obj{"id": s.id}); return code != 200 })
	s.login("s3cret")
	s.ready()
	r.good("files-list", obj{"id": s.id})
	r.good("close", obj{"id": s.id})
	eventually(t, "closed", func() bool { r.mu.Lock(); defer r.mu.Unlock(); return len(r.links) == 0 })
}

func TestNoFiles(t *testing.T) {
	b := newBox(t)
	b.none = true
	r := newRig(t)
	s := r.box(b)
	s.login("s3cret")
	if st := s.ready(); !strings.Contains(st["error"].(string), "sftp-server") {
		t.Fatal(st)
	}
	l := r.open(obj{})
	r.bad("files", obj{"id": l.id}, "只能和远程服务器")
}

func TestLocalName(t *testing.T) {
	for in, want := range map[string]string{"a.txt": "a.txt", "a:b?.txt": "a_b_.txt", "con.txt": "_con.txt", "COM1": "_COM1", "x. ": "x", "...": "_", "": "_", `..\x`: ".._x", "command": "command"} {
		if got := localName(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

func TestFilesCommand(t *testing.T) {
	c := Host{Keep: true}.filesCommand(2)
	if strings.Contains(c, `"`) || !strings.Contains(c, "-t =main-2: x#{pane_pid}") || strings.Count(c, "'") != 2 {
		t.Fatal(c)
	}
}

// With the real programs: the folder is that of the shell in tmux.
func TestFilesKept(t *testing.T) {
	newServer(t, true)
	if _, err := os.Stat("/usr/lib/openssh/sftp-server"); err != nil {
		t.Skip("no sftp-server")
	}
	r := newRig(t)
	a := r.open(obj{"shell": r.keep(true)})
	a.until("continue connecting")
	a.say("yes\r")
	a.until("[main]")
	dir, _ := filepath.EvalSymlinks(t.TempDir())
	os.WriteFile(filepath.Join(dir, "here"), []byte("x"), 0600)
	a.say("cd " + dir + "; echo in-$((40+2))\r")
	a.until("in-42")
	r.good("files", obj{"id": a.id})
	if st := a.ready(); !st["ready"].(bool) {
		t.Fatal(st)
	}
	if l := r.good("files-list", obj{"id": a.id, "path": "here"}); l["path"] != dir || l["file"] != "here" {
		t.Fatal(l)
	}
}
