//go:build !fake

package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

type winSystem struct{}

func newSystem() System { return winSystem{} }

// ps runs a PowerShell script without a window. vars reach it as $env:AP_*.
func ps(script string, vars ...string) (string, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePS(script))
	cmd.Env = append(os.Environ(), vars...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	out, err := cmd.Output()
	if err != nil {
		return "", errors.New("PowerShell 执行失败")
	}
	return strings.TrimSpace(strings.TrimPrefix(string(out), "\ufeff")), nil
}

func (winSystem) Installed() ([]Found, error) {
	out, err := ps(psInstalled)
	if err != nil {
		return nil, err
	}
	var items []Found
	if err := json.Unmarshal([]byte(out), &items); err != nil {
		return nil, errors.New("无法读取开始菜单")
	}
	return winFound(items, winChromium), nil
}

func (winSystem) Chromium(path, args string) bool { return winChromium(path) }

func mine(a App) []string {
	name, dir := winImage(a)
	return []string{"AP_NAME=" + name, "AP_DIR=" + dir + `\`}
}

func (winSystem) Running(a App) ([]string, error) {
	out, err := ps(psRunning, mine(a)...)
	if err != nil || out == "" {
		return nil, err
	}
	return strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n"), nil
}

func (winSystem) Quit(a App) error {
	_, err := ps(psQuit, mine(a)...)
	return err
}

// Start runs the application on its own: it outlives this program and
// AnyPath, and gets none of the plugin's credentials.
func (winSystem) Start(a App, proxy, data string) error {
	plan := winStart(a, proxy)
	cmd := exec.Command(plan.Path, plan.Args...)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(kv), "ANYPATH_") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.Env = append(cmd.Env, plan.Env...)
	// DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
	attr := &syscall.SysProcAttr{CreationFlags: 0x00000008 | 0x00000200}
	if plan.Raw != "" {
		// CREATE_NEW_CONSOLE
		attr = &syscall.SysProcAttr{CreationFlags: 0x00000010, CmdLine: plan.Raw}
		cmd.Dir = os.Getenv("USERPROFILE")
	} else {
		cmd.Dir = winDir(a.Path)
	}
	cmd.SysProcAttr = attr
	if err := cmd.Start(); err != nil {
		return errors.New("无法启动：" + err.Error())
	}
	return cmd.Process.Release()
}

func (winSystem) Shortcut(a App, launcher string) (string, error) {
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
	out, err := ps(psShortcut,
		"AP_NAME="+winFileName(a.Name), "AP_TARGET="+launcher, "AP_ARGS=run "+a.ID,
		"AP_ICON="+winIcon(a, exists), "AP_DESC="+both("经代理启动 %s", a.Name).said())
	if err != nil || out == "" {
		return "", errors.New("无法创建桌面快捷方式")
	}
	return out, nil
}

func (winSystem) Icon(a App) ([]byte, error) {
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
	out, err := ps(psIcon, "AP_ICON="+winIconFile(a, exists))
	if err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(out)
}

func (winSystem) Unshortcut(path string) error {
	if name := strings.ToLower(path); !strings.HasSuffix(name, "（代理）.lnk") && !strings.HasSuffix(name, " (proxy).lnk") { // 原文
		return errors.New("不是本插件创建的快捷方式：" + path)
	}
	return os.Remove(path)
}

var messageBox = syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")

func box(text string, flags uintptr) uintptr {
	t, _ := syscall.UTF16PtrFromString(text)
	c, _ := syscall.UTF16PtrFromString(say("代理启动"))
	// MB_SETFOREGROUND | MB_TOPMOST
	r, _, _ := messageBox.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), flags|0x00010000|0x00040000)
	return r
}

func (winSystem) Alert(text string) { box(text, 0x30) }

func (winSystem) Confirm(text, ok string) bool {
	return box(both("%s\n\n点「确定」%s。", text, ok).said(), 0x30|0x1) == 1
}
