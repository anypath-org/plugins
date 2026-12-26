//go:build !windows

package main

import (
	"bufio"
	"errors"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

const foldEnv = false

type unixTerminal struct {
	*os.File
	cmd  *exec.Cmd
	told int
}

func startTerminal(sh shell, dir string, env []string, cols, rows int) (terminal, error) {
	c := exec.Command(sh.path, sh.args...)
	// A login shell, as in the system's terminal: programs started from the
	// desktop have next to no PATH.
	c.Args[0] = "-" + filepath.Base(sh.path)
	c.Dir, c.Env = dir, with(env, "PWD="+dir, "SHELL="+sh.path)
	f, err := pty.StartWithSize(c, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return nil, err
	}
	return &unixTerminal{File: f, cmd: c}, nil
}

// startPiped starts a program whose input and output are pipes, while it
// asks its questions in a terminal.
func startPiped(sh shell, dir string, env []string, cols, rows int) (terminal, io.WriteCloser, io.ReadCloser, error) {
	c := exec.Command(sh.path, sh.args...)
	c.Dir, c.Env = dir, with(env, "PWD="+dir)
	master, tty, err := pty.Open()
	if err != nil {
		return nil, nil, nil, err
	}
	defer tty.Close()
	pty.Setsize(master, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	inR, inW, err := os.Pipe()
	if err != nil {
		master.Close()
		return nil, nil, nil, err
	}
	defer inR.Close()
	outR, outW, err := os.Pipe()
	if err != nil {
		master.Close()
		inW.Close()
		return nil, nil, nil, err
	}
	defer outW.Close()
	c.Stdin, c.Stdout, c.Stderr = inR, outW, tty
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 2}
	if err := c.Start(); err != nil {
		master.Close()
		inW.Close()
		outR.Close()
		return nil, nil, nil, err
	}
	return &unixTerminal{File: master, cmd: c}, inW, outR, nil
}

func (t *unixTerminal) Resize(cols, rows int) error {
	return pty.Setsize(t.File, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

// front is the process group in the foreground.
func (t *unixTerminal) front() int {
	n := 0
	if c, err := t.SyscallConn(); err == nil {
		c.Control(func(fd uintptr) { n, _ = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP) })
	}
	return n
}

func (t *unixTerminal) Busy() bool {
	n := t.front()
	return n > 0 && n != t.cmd.Process.Pid
}

func (t *unixTerminal) Dir() string {
	pid := strconv.Itoa(t.cmd.Process.Pid)
	if runtime.GOOS == "linux" {
		s, _ := os.Readlink("/proc/" + pid + "/cwd")
		return s
	}
	out, _ := exec.Command("/usr/sbin/lsof", "-a", "-d", "cwd", "-p", pid, "-Fn").Output()
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, "n/") {
			return l[1:]
		}
	}
	return ""
}

func (t *unixTerminal) Wait() int {
	err := t.cmd.Wait()
	var e *exec.ExitError
	if errors.As(err, &e) {
		if s, ok := e.Sys().(syscall.WaitStatus); ok && s.Signaled() {
			return 128 + int(s.Signal())
		}
		return e.ExitCode()
	}
	return 0
}

// Hangup remembers the program in front: after the shell has ended, the
// terminal no longer tells which it was.
func (t *unixTerminal) Hangup() {
	if t.told = t.front(); t.told > 1 {
		syscall.Kill(-t.told, syscall.SIGHUP)
	}
	syscall.Kill(-t.cmd.Process.Pid, syscall.SIGHUP)
}
func (t *unixTerminal) Left() bool { return t.told > 1 && syscall.Kill(-t.told, 0) == nil }
func (t *unixTerminal) Kill() {
	if t.told > 1 {
		syscall.Kill(-t.told, syscall.SIGKILL)
	}
	syscall.Kill(-t.cmd.Process.Pid, syscall.SIGKILL)
}
func (t *unixTerminal) Close() { t.File.Close() }

// loginShell is the one of the user's account.
func loginShell() string {
	if s := os.Getenv("SHELL"); usable(s) {
		return s
	}
	if u, err := user.Current(); err == nil && runtime.GOOS == "darwin" {
		out, _ := exec.Command("/usr/bin/dscl", ".", "-read", "/Users/"+u.Username, "UserShell").Output()
		if s := strings.TrimSpace(strings.TrimPrefix(string(out), "UserShell:")); usable(s) {
			return s
		}
	}
	for _, s := range []string{"/bin/zsh", "/bin/bash"} {
		if usable(s) {
			return s
		}
	}
	return "/bin/sh"
}

func usable(path string) bool {
	fi, err := os.Stat(path)
	return filepath.IsAbs(path) && err == nil && !fi.IsDir() && fi.Mode()&0111 != 0
}

// findShells lists the login shell first, then the others of /etc/shells.
func findShells() []shell {
	first := loginShell()
	paths := []string{first}
	if f, err := os.Open("/etc/shells"); err == nil {
		defer f.Close()
		for in := bufio.NewScanner(f); in.Scan(); {
			s := strings.TrimSpace(in.Text())
			if usable(s) && !slices.ContainsFunc(paths, func(o string) bool { return filepath.Base(o) == filepath.Base(s) }) &&
				!slices.Contains([]string{"rbash", "tmux", "screen", "csh", "git-shell"}, filepath.Base(s)) {
				paths = append(paths, s)
			}
		}
	}
	var out []shell
	for _, p := range paths {
		out = append(out, shell{ID: p, Name: filepath.Base(p), path: p})
	}
	return out
}

// sshCommand runs ssh from a login shell: programs that the configuration
// starts (ProxyCommand) need the user's PATH.
func sshCommand(args []string) (string, []string, error) {
	path, err := exec.LookPath("ssh")
	if err != nil || !filepath.IsAbs(path) {
		return "", nil, errors.New("没有找到 ssh，请先安装 OpenSSH 客户端")
	}
	line := "exec"
	for _, a := range append([]string{path}, args...) {
		line += " '" + strings.ReplaceAll(a, "'", `'\''`) + "'"
	}
	return loginShell(), []string{"-l", "-c", line}, nil
}

// localized gives shells a language where the desktop did not pass one;
// without it Chinese is shown as question marks.
func localized(env []string) []string {
	if lookup(env, "LC_ALL") != "" || lookup(env, "LC_CTYPE") != "" || lookup(env, "LANG") != "" || runtime.GOOS != "darwin" {
		return env
	}
	out, _ := exec.Command("/usr/bin/defaults", "read", "-g", "AppleLocale").Output()
	return with(env, "LANG="+macLocale(string(out), func(n string) bool {
		_, err := os.Stat("/usr/share/locale/" + n)
		return err == nil
	}))
}

func systemBuild() int { return 0 }

func clipboard() (string, error) {
	list := [][]string{{"wl-paste", "-n"}, {"xclip", "-o", "-selection", "clipboard"}, {"xsel", "-ob"}}
	if runtime.GOOS == "darwin" {
		list = [][]string{{"/usr/bin/pbpaste"}}
	}
	for _, x := range list {
		if path, err := exec.LookPath(x[0]); err == nil {
			c := exec.Command(path, x[1:]...)
			c.Env = with(os.Environ(), "LC_ALL=en_US.UTF-8")
			b, err := c.Output()
			if err != nil {
				return "", nil // nothing there, or no text
			}
			return string(b), nil
		}
	}
	return "", errors.New("无法读取剪贴板，请用快捷键粘贴")
}

func openPage(address string) error {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "/usr/bin/open"
	}
	c := exec.Command(name, address)
	if err := c.Start(); err != nil {
		return err
	}
	go c.Wait()
	return nil
}
