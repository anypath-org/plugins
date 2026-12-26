package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const foldEnv = true

// winTerminal is a pseudoconsole (ConPTY, Windows 10 1809 and later).
type winTerminal struct {
	in, out *os.File
	process windows.Handle
	pid     uint32
	opaque  bool

	mu      sync.Mutex
	console windows.Handle
	closed  bool
}

func startTerminal(sh shell, dir string, env []string, cols, rows int) (terminal, error) {
	return startConsole(sh, dir, env, cols, rows, nil)
}

// startPiped starts a program whose input and output are pipes, while it
// asks its questions in a console. Its messages are shown there, too.
func startPiped(sh shell, dir string, env []string, cols, rows int) (terminal, io.WriteCloser, io.ReadCloser, error) {
	var ours, theirs []windows.Handle
	defer func() {
		for _, h := range theirs {
			windows.CloseHandle(h)
		}
	}()
	pipe := func(write bool) error {
		var r, w windows.Handle
		if err := windows.CreatePipe(&r, &w, nil, 0); err != nil {
			return err
		}
		if write {
			r, w = w, r
		}
		ours, theirs = append(ours, r), append(theirs, w)
		return windows.SetHandleInformation(w, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT)
	}
	fail := func(err error) (terminal, io.WriteCloser, io.ReadCloser, error) {
		for _, h := range ours {
			windows.CloseHandle(h)
		}
		return nil, nil, nil, err
	}
	for _, write := range []bool{true, false, false} {
		if err := pipe(write); err != nil {
			return fail(err)
		}
	}
	t, err := startConsole(sh, dir, env, cols, rows, theirs)
	if err != nil {
		return fail(err)
	}
	c := &saidConsole{winTerminal: t, both: make(chan []byte)}
	go c.pass(t.out, false)
	go c.pass(os.NewFile(uintptr(ours[2]), "err"), true)
	return c, os.NewFile(uintptr(ours[0]), "stdin"), os.NewFile(uintptr(ours[1]), "stdout"), nil
}

// saidConsole shows what the program writes to its error pipe with what is
// in the console.
type saidConsole struct {
	*winTerminal
	both chan []byte
	rest []byte
	over int
}

func (c *saidConsole) pass(f *os.File, lines bool) {
	for {
		p := make([]byte, 4096)
		n, err := f.Read(p)
		if p = p[:n]; lines {
			p = bytes.ReplaceAll(bytes.ReplaceAll(p, []byte("\r\n"), []byte("\n")), []byte("\n"), []byte("\r\n"))
		}
		if n > 0 {
			c.both <- p
		}
		if err != nil {
			if lines {
				f.Close()
			}
			c.both <- nil
			return
		}
	}
}

func (c *saidConsole) Read(p []byte) (int, error) {
	for len(c.rest) == 0 {
		if c.over == 2 {
			return 0, io.EOF
		}
		if c.rest = <-c.both; c.rest == nil {
			c.over++
		}
	}
	n := copy(p, c.rest)
	c.rest = c.rest[n:]
	return n, nil
}

func startConsole(sh shell, dir string, env []string, cols, rows int, std []windows.Handle) (*winTerminal, error) {
	if windows.RtlGetVersion().BuildNumber < 17763 {
		return nil, errors.New("需要 Windows 10 1809 或更高版本")
	}
	var inR, inW, outR, outW windows.Handle
	if err := windows.CreatePipe(&inR, &inW, nil, 0); err != nil {
		return nil, err
	}
	if err := windows.CreatePipe(&outR, &outW, nil, 0); err != nil {
		windows.CloseHandle(inR)
		windows.CloseHandle(inW)
		return nil, err
	}
	t := &winTerminal{in: os.NewFile(uintptr(inW), "in"), out: os.NewFile(uintptr(outR), "out"), opaque: sh.opaque}
	err := windows.CreatePseudoConsole(windows.Coord{X: int16(cols), Y: int16(rows)}, inR, outW, 0, &t.console)
	windows.CloseHandle(inR)
	windows.CloseHandle(outW)
	if err != nil {
		t.in.Close()
		t.out.Close()
		return nil, err
	}
	if err := t.start(sh, dir, env, std); err != nil {
		go t.out.Close()
		t.in.Close()
		windows.ClosePseudoConsole(t.console)
		return nil, err
	}
	return t, nil
}

func (t *winTerminal) start(sh shell, dir string, env []string, std []windows.Handle) error {
	list, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return err
	}
	defer list.Delete()
	// The attribute is the handle itself, not a pointer to it.
	if err := list.Update(windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, *(*unsafe.Pointer)(unsafe.Pointer(&t.console)), unsafe.Sizeof(t.console)); err != nil {
		return err
	}
	si := &windows.StartupInfoEx{ProcThreadAttributeList: list.List()}
	si.Cb = uint32(unsafe.Sizeof(*si))
	// Empty handles: else the shell gets this program's, which are the
	// host's pipes, and writes there instead of into the console.
	si.Flags = windows.STARTF_USESTDHANDLES
	if len(std) == 3 {
		// Only these are passed on.
		if err := list.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&std[0]), uintptr(len(std))*unsafe.Sizeof(std[0])); err != nil {
			return err
		}
		si.StdInput, si.StdOutput, si.StdErr = std[0], std[1], std[2]
	}
	path, err := windows.UTF16PtrFromString(sh.path)
	if err != nil {
		return err
	}
	line, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{sh.path}, sh.args...)))
	if err != nil {
		return err
	}
	var where *uint16
	if !sh.opaque || filepath.IsAbs(dir) {
		if where, err = windows.UTF16PtrFromString(dir); err != nil {
			return err
		}
	}
	var pi windows.ProcessInformation
	err = windows.CreateProcess(path, line, nil, nil, len(std) > 0, windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_UNICODE_ENVIRONMENT, envBlock(env), where, &si.StartupInfo, &pi)
	runtime.KeepAlive(si)
	runtime.KeepAlive(std)
	if err != nil {
		return err
	}
	windows.CloseHandle(pi.Thread)
	t.process, t.pid = pi.Process, pi.ProcessId
	return nil
}

func envBlock(env []string) *uint16 {
	env = slices.Clone(env)
	slices.SortFunc(env, func(a, b string) int { return strings.Compare(strings.ToUpper(a), strings.ToUpper(b)) })
	var b []uint16
	for _, kv := range env {
		if !strings.Contains(kv, "\x00") {
			b = append(append(b, utf16.Encode([]rune(kv))...), 0)
		}
	}
	b = append(b, 0, 0)
	return &b[0]
}

func (t *winTerminal) Read(p []byte) (int, error)  { return t.out.Read(p) }
func (t *winTerminal) Write(p []byte) (int, error) { return t.in.Write(p) }

func (t *winTerminal) Resize(cols, rows int) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return nil
	}
	return windows.ResizePseudoConsole(t.console, windows.Coord{X: int16(cols), Y: int16(rows)})
}

// Busy: the shell has a child other than the console's own.
func (t *winTerminal) Busy() bool {
	if t.opaque {
		return false
	}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(snap)
	e := windows.ProcessEntry32{}
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		name := strings.ToLower(windows.UTF16ToString(e.ExeFile[:]))
		if e.ParentProcessID == t.pid && name != "conhost.exe" && name != "openconsole.exe" {
			return true
		}
	}
	return false
}

func (t *winTerminal) Dir() string { return "" }

func (t *winTerminal) Wait() int {
	windows.WaitForSingleObject(t.process, windows.INFINITE)
	var code uint32
	windows.GetExitCodeProcess(t.process, &code)
	return int(int32(code))
}

// Hangup closes the console: Windows tells every program in it.
func (t *winTerminal) Hangup() { go t.Close() }

func (t *winTerminal) Left() bool { return false }

func (t *winTerminal) Kill() { windows.TerminateProcess(t.process, 1) }

// Close may last until the output has been read.
func (t *winTerminal) Close() {
	t.mu.Lock()
	first := !t.closed
	t.closed = true
	t.mu.Unlock()
	if !first {
		return
	}
	t.in.Close()
	done := make(chan struct{})
	go func() { windows.ClosePseudoConsole(t.console); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
}

func file(parts ...string) string {
	p := filepath.Join(parts...)
	if fi, err := os.Stat(p); !filepath.IsAbs(p) || err != nil || fi.IsDir() {
		return ""
	}
	return p
}

func findShells() []shell {
	var out []shell
	system := os.Getenv("SystemRoot") + `\System32`
	seven, _ := exec.LookPath("pwsh.exe")
	if !filepath.IsAbs(seven) {
		seven = file(os.Getenv("ProgramFiles"), `PowerShell\7\pwsh.exe`)
	}
	if seven != "" {
		out = append(out, shell{ID: "pwsh", Name: "PowerShell 7", path: seven, args: []string{"-NoLogo"}})
	}
	if p := file(system, `WindowsPowerShell\v1.0\powershell.exe`); p != "" {
		out = append(out, shell{ID: "powershell", Name: "Windows PowerShell", path: p, args: []string{"-NoLogo"}})
	}
	if p := file(system, "cmd.exe"); p != "" {
		out = append(out, shell{ID: "cmd", Name: "命令提示符", path: p})
	}
	for _, root := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		if at := readKey(root, `SOFTWARE\GitForWindows`, "InstallPath"); at != "" {
			// The one in bin only starts this one, and would always look busy.
			if p := file(at, `usr\bin\bash.exe`); p != "" {
				out = append(out, shell{ID: "gitbash", Name: "Git Bash", path: p, args: []string{"--login", "-i"}, env: []string{"MSYSTEM=MINGW64", "CHERE_INVOKING=1"}})
				break
			}
		}
	}
	// From the registry: wsl.exe without WSL offers to install it.
	if p := file(system, "wsl.exe"); p != "" {
		const lxss = `Software\Microsoft\Windows\CurrentVersion\Lxss`
		if k, err := registry.OpenKey(registry.CURRENT_USER, lxss, registry.READ); err == nil {
			defer k.Close()
			names, _ := k.ReadSubKeyNames(-1)
			for _, n := range names {
				d := readKey(registry.CURRENT_USER, lxss+`\`+n, "DistributionName")
				if d != "" && !strings.HasPrefix(d, "docker-desktop") {
					out = append(out, shell{ID: "wsl:" + d, Name: "WSL · " + d, path: p, args: []string{"-d", d}, opaque: true})
				}
			}
		}
	}
	return out
}

// sshCommand prefers the system's ssh, which knows the system's ssh-agent.
func sshCommand(args []string) (string, []string, error) {
	path := file(os.Getenv("SystemRoot"), `System32\OpenSSH\ssh.exe`)
	if path == "" {
		path, _ = exec.LookPath("ssh.exe")
	}
	if !filepath.IsAbs(path) {
		return "", nil, errors.New("没有找到 ssh。请在 Windows 设置的「可选功能」里添加「OpenSSH 客户端」，再试一次")
	}
	return path, args, nil
}

func readKey(root registry.Key, path, name string) string {
	k, err := registry.OpenKey(root, path, registry.READ)
	if err != nil {
		return ""
	}
	defer k.Close()
	s, _, _ := k.GetStringValue(name)
	return s
}

func localized(env []string) []string { return env }

func systemBuild() int { return int(windows.RtlGetVersion().BuildNumber) }

var (
	user32           = windows.NewLazySystemDLL("user32.dll")
	kernel32         = windows.NewLazySystemDLL("kernel32.dll")
	openClipboard    = user32.NewProc("OpenClipboard")
	closeClipboard   = user32.NewProc("CloseClipboard")
	getClipboardData = user32.NewProc("GetClipboardData")
	globalLock       = kernel32.NewProc("GlobalLock")
	globalUnlock     = kernel32.NewProc("GlobalUnlock")
)

func clipboard() (string, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ok := uintptr(0)
	for i := 0; i < 10 && ok == 0; i++ { // another program may hold it
		if ok, _, _ = openClipboard.Call(0); ok == 0 {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if ok == 0 {
		return "", errors.New("剪贴板正被其他程序使用，请重试")
	}
	defer closeClipboard.Call()
	const unicodeText = 13
	h, _, _ := getClipboardData.Call(unicodeText)
	if h == 0 {
		return "", nil
	}
	p, _, _ := globalLock.Call(h)
	if p == 0 {
		return "", nil
	}
	defer globalUnlock.Call(h)
	return windows.UTF16PtrToString(*(**uint16)(unsafe.Pointer(&p))), nil
}

func openPage(address string) error {
	p, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return err
	}
	verb, _ := windows.UTF16PtrFromString("open")
	return windows.ShellExecute(0, verb, p, nil, nil, windows.SW_SHOWNORMAL)
}
