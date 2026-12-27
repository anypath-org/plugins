package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestHosts(t *testing.T) {
	r := newRig(t)
	set := defaults()
	set.Hosts = []Host{{Name: " 主机 ", Address: " root@10.0.0.1:2222 "}, {Address: "me@fe80::1", Keep: true}}
	r.good("settings", obj{"settings": set})
	back := loadSettings(filepath.Join(r.data, "settings.json")).Hosts
	if h := back[0]; h.Name != "主机" || h.Address != "root@10.0.0.1" || h.Port != 2222 || h.ID == "" || back[1].Address != "me@fe80::1" || back[1].Port != 0 {
		t.Fatal(back)
	}
	for _, bad := range []string{"", "-oProxyCommand=x", "a b", "root@", "root@-x", "a;b", "a$(b)", "a'b", `a"b`, "a\nb", "*.x"} {
		set.Hosts = []Host{{Address: bad}}
		r.bad("settings", obj{"settings": set}, "服务器地址无效")
	}
	set.Hosts = []Host{{Address: "a", Port: 70000}}
	r.bad("settings", obj{"settings": set}, "端口")
	r.bad("open", obj{"shell": "host:gone"}, "找不到这台服务器")
	r.bad("open", obj{"shell": "ssh:-oProxyCommand=x"}, "服务器地址无效")
	if h, err := r.server("ssh:me@x:2222"); err != nil || h.Address != "me@x" || h.Port != 2222 || h.ID != "ssh:me@x:2222" {
		t.Error(h, err)
	}

	args := strings.Join(Host{Address: "me@x", Port: 22, Key: "k y", Keep: true}.arguments(3), "|")
	if !strings.Contains(args, "|-p|22|-i|k y|--|me@x|exec sh -c '") || !strings.Contains(args, "-A -s main-3;") || strings.Contains(args, `"`) {
		t.Error(args)
	}
	if args := (Host{Address: "x"}).arguments(1); args[len(args)-1] != "x" {
		t.Error(args)
	}
}

func TestReadHosts(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".ssh")
	os.MkdirAll(filepath.Join(dir, "d"), 0700)
	for name, text := range map[string]string{
		"config":   "\ufeff# Host no\r\nInclude d/*.conf\r\nHost web  \"db 1\" db2 *.lan !x # note\r\n  HostName 1.2.3.4\r\nhost=eq\nMatch host m\nInclude config\nInclude ~/other\nHost web\nHost *\n",
		"d/a.conf": "Host inner\n",
	} {
		os.WriteFile(filepath.Join(dir, name), []byte(text), 0600)
	}
	os.WriteFile(filepath.Join(home, "other"), []byte("HOST tilde"), 0600)
	if got := strings.Join(readHosts(dir, "config"), " "); got != "inner web db2 eq tilde" {
		t.Fatal(got)
	}
	if got := readHosts(dir, "missing"); got == nil || len(got) != 0 {
		t.Fatal(got)
	}
}

func TestFindKeys(t *testing.T) {
	r := newRig(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	none := r.good("keys", obj{})
	if fmt.Sprint(none["keys"], none["putty"]) != "[] []" {
		t.Fatal(none)
	}
	dir := filepath.Join(home, ".ssh")
	os.MkdirAll(filepath.Join(dir, "folder"), 0700)
	for name, text := range map[string]string{
		"id_ed25519": "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret", "id_ed25519.pub": "ssh-ed25519 AAAA", "aws.pem": "-----BEGIN RSA PRIVATE KEY-----\r\nsecret",
		"cert.pem": "-----BEGIN CERTIFICATE-----\n", "old.ppk": "PuTTY-User-Key-File-3: ssh-ed25519\n", "config": "Host x\n", "empty": "",
		"big": "-----BEGIN RSA PRIVATE KEY-----\n" + strings.Repeat("x", 65<<10),
	} {
		os.WriteFile(filepath.Join(dir, name), []byte(text), 0600)
	}
	for _, in := range []obj{{}, {"dir": dir}} {
		_, raw := r.call("keys", in)
		var l keyList
		json.Unmarshal(raw, &l)
		if l.Dir != dir || strings.Join(l.Keys, " ") != "aws.pem id_ed25519" || strings.Join(l.Putty, " ") != "old.ppk" || strings.Contains(string(raw), "secret") {
			t.Fatal(string(raw))
		}
	}
	r.bad("keys", obj{"dir": "relative"}, "目录无效")
	r.bad("keys", obj{"dir": filepath.Join(home, "gone")}, "无法读取")
}

// The system's own ssh, on every system: nobody listens.
func TestRefused(t *testing.T) {
	if _, _, err := sshCommand(nil); err != nil {
		t.Skip(err)
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	r := newRig(t)
	set := defaults()
	set.Hosts = []Host{{Name: "关着的", Address: "me@127.0.0.1", Port: port, Keep: true}}
	id := hostPrefix + r.good("settings", obj{"settings": set})["hosts"].([]any)[0].(obj)["id"].(string)
	s := r.open(obj{"shell": id})
	s.asks = true
	s.end()
	if s.code != disconnected || !strings.Contains(s.text, "refused") {
		t.Fatal(s.code, s.text)
	}
	// The view hears of the end before the notification goes out.
	eventually(t, "a notice", func() bool { return r.told() == "关着的|连接已断开" })
}

// server runs a real sshd for this user. ANYPATH_TEST_ROOT may hold unpacked
// packages where it or tmux is not installed.
type server struct {
	t    *testing.T
	cmd  *exec.Cmd
	addr string
}

func newServer(t *testing.T, tmux bool) *server {
	root := os.Getenv("ANYPATH_TEST_ROOT")
	sshd := root + "/usr/sbin/sshd"
	if _, err := os.Stat(sshd); err != nil || runtime.GOOS != "linux" {
		t.Skip("no sshd")
	}
	mux, err := exec.LookPath("tmux")
	if root != "" {
		mux, err = root+"/usr/bin/tmux", nil
	}
	if tmux && err != nil {
		t.Skip("no tmux")
	}
	dir := t.TempDir()
	at := func(n string) string { return filepath.Join(dir, n) }
	write := func(n, text string, mode os.FileMode) {
		if err := os.WriteFile(at(n), []byte(text), mode); err != nil {
			t.Fatal(err)
		}
	}
	for _, k := range []string{"host", "me"} {
		if out, err := exec.Command("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", at(k)).CombinedOutput(); err != nil {
			t.Skip(string(out))
		}
	}
	os.Mkdir(at("bin"), 0700)
	for _, n := range []string{"sh", "bash", "cat", "sleep"} {
		p, _ := exec.LookPath(n)
		os.Symlink(p, at("bin/"+n))
	}
	if tmux {
		os.Symlink(mux, at("bin/tmux"))
	}
	pub, _ := os.ReadFile(at("me.pub"))
	write("keys", string(pub), 0600)
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := l.Addr().String()
	_, port, _ := net.SplitHostPort(addr)
	l.Close()
	conf := fmt.Sprintf("ListenAddress %s\nHostKey %s\nAuthorizedKeysFile %s\nStrictModes no\nUsePAM no\nPidFile none\nSetEnv PATH=%s TMUX_TMPDIR=%s LD_LIBRARY_PATH=%s LANG=C.UTF-8\n",
		addr, at("host"), at("keys"), at("bin"), dir, root+"/usr/lib/x86_64-linux-gnu")
	if root != "" {
		conf += "SshdSessionPath " + root + "/usr/lib/openssh/sshd-session\nSshdAuthPath " + root + "/usr/lib/openssh/sshd-auth\n"
	}
	write("sshd_config", conf, 0600)
	u, _ := user.Current()
	// Nothing of the user's own ~/.ssh is read or written.
	write("config", fmt.Sprintf("Host box\nHostName 127.0.0.1\nPort %s\nUser %s\nIdentityFile %s\nIdentitiesOnly yes\nUserKnownHostsFile %s\n", port, u.Username, at("me"), at("known")), 0600)
	real, err := exec.LookPath("ssh")
	if err != nil {
		t.Skip(err)
	}
	os.Mkdir(at("client"), 0700)
	write("client/ssh", "#!/bin/sh\nexec "+real+" -F "+at("config")+" \"$@\"\n", 0700)
	t.Setenv("PATH", at("client")+":"+os.Getenv("PATH"))
	c := exec.Command(sshd, "-D", "-e", "-f", at("sshd_config"))
	log, _ := os.Create(at("log"))
	c.Stderr = log
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	s := &server{t: t, cmd: c, addr: addr}
	t.Cleanup(func() {
		s.cut()
		c.Process.Kill()
		c.Wait()
		if tmux {
			k := exec.Command(mux, "kill-server")
			k.Env = append(os.Environ(), "TMUX_TMPDIR="+dir, "LD_LIBRARY_PATH="+root+"/usr/lib/x86_64-linux-gnu")
			k.Run()
		}
		if t.Failed() {
			b, _ := os.ReadFile(at("log"))
			t.Log(string(b))
		}
	})
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if c, err := net.Dial("tcp", addr); err == nil {
			c.Close()
			return s
		}
		if time.Now().After(end) {
			b, _ := os.ReadFile(at("log"))
			t.Fatal("sshd: ", string(b))
		}
	}
}

// cut breaks every connection.
func (s *server) cut() {
	out, _ := exec.Command("pgrep", "-P", fmt.Sprint(s.cmd.Process.Pid)).Output()
	for _, p := range strings.Fields(string(out)) {
		kids, _ := exec.Command("pgrep", "-P", p).Output()
		exec.Command("kill", append([]string{"-9", p}, strings.Fields(string(kids))...)...).Run()
	}
}

func (r *rig) keep(on bool) string {
	set := defaults()
	set.Hosts = []Host{{Name: "盒子", Address: "box", Keep: on}}
	return hostPrefix + r.good("settings", obj{"settings": set})["hosts"].([]any)[0].(obj)["id"].(string)
}

func TestServer(t *testing.T) {
	sv := newServer(t, false)
	r := newRig(t)
	s := r.open(obj{"shell": "ssh:box"})
	s.until("continue connecting") // never answered for the user
	s.say("yes\r")
	s.say("echo at-$((40+2)) 中文\r")
	s.until("at-42 中文")
	if !r.good("busy", obj{"id": s.id})["busy"].(bool) {
		t.Error("closing would not ask")
	}
	// Beside it: the same server.
	b := r.open(obj{"from": s.id})
	b.say("echo by-$((40+3))\r")
	b.until("by-43")
	r.good("watching", obj{"ids": []string{b.id}})
	sv.cut()
	s.end()
	b.end()
	if s.code != disconnected || r.told() != "box|连接已断开" {
		t.Fatal(s.code, r.told())
	}
	n := r.open(obj{"again": s.id, "shell": "ssh:box"})
	n.say("exit\r")
	n.end()
	if n.code == disconnected { // Ubuntu's .bash_logout makes it 1
		t.Fatal(n.code, n.text)
	}
	// Closed by the user: nothing to tell.
	c := r.open(obj{"shell": "ssh:box"})
	c.say("echo c-$((1+1))\r")
	c.until("c-2")
	r.good("close", obj{"id": c.id})
	time.Sleep(300 * time.Millisecond)
	if strings.Count(r.told(), "|") != 1 {
		t.Fatal(r.told())
	}
	// Without tmux there: said, and a shell all the same.
	k := r.open(obj{"shell": r.keep(true)})
	k.until("服务器上没有 tmux")
	k.say("echo k-$((1+1))\r")
	k.until("k-2")
}

func TestKept(t *testing.T) {
	sv := newServer(t, true)
	r := newRig(t)
	id := r.keep(true)
	a := r.open(obj{"shell": id})
	a.until("continue connecting")
	a.say("yes\r")
	a.until("[main]")
	a.say("X=first; echo a-$((40+2)) 中文\r")
	a.until("a-42 中文")
	b := r.open(obj{"from": a.id})
	b.until("[main-2]")
	b.say("X=second; echo b-$((40+2))\r")
	b.until("b-42")
	if r.good("busy", obj{"id": a.id})["busy"].(bool) {
		t.Error("asks although it goes on")
	}
	sv.cut()
	a.end()
	b.end()
	// In the other order: each finds its own again.
	b2 := r.open(obj{"again": b.id})
	r.good("close", obj{"id": b.id})
	a2 := r.open(obj{"again": a.id})
	r.good("close", obj{"id": a.id})
	b2.say("clear; echo is-$X\r")
	b2.until("is-second")
	a2.say("clear; echo is-$X\r")
	a2.until("is-first")
	var st struct{ Sessions []sessionView }
	_, raw := r.call("state", nil)
	json.Unmarshal(raw, &st)
	if len(st.Sessions) != 2 || !slices.ContainsFunc(st.Sessions, func(v sessionView) bool {
		return v.Remote && v.Keep && v.Kind == "盒子" && v.Address == "box" && v.Kept == "main-2"
	}) {
		t.Fatal(string(raw))
	}
}
