//go:build !fake

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

type macSystem struct{}

func newSystem() System { return macSystem{} }

func (macSystem) Installed() ([]Found, error) {
	dirs := []string{"/Applications"}
	if home, err := os.UserHomeDir(); err == nil {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	return macFound(dirs), nil
}

func (macSystem) Chromium(path, args string) bool { return macChromium(path) }

func mains(a App) ([]int, []string, error) {
	out, err := exec.Command("/bin/ps", "-axww", "-o", "pid=,args=").Output()
	if err != nil {
		return nil, nil, err
	}
	pids, lines := macMain(string(out), a.Path)
	return pids, lines, nil
}

func (macSystem) Running(a App) ([]string, error) {
	_, lines, err := mains(a)
	return lines, err
}

// Quit sends the signal applications handle as a normal quit.
func (macSystem) Quit(a App) error {
	pids, _, err := mains(a)
	for _, pid := range pids {
		syscall.Kill(pid, syscall.SIGTERM)
	}
	return err
}

func open(args ...string) error {
	out, err := exec.Command("/usr/bin/open", args...).CombinedOutput()
	if err != nil {
		if text := strings.TrimSpace(string(out)); text != "" {
			return errors.New("无法打开：" + text)
		}
		return err
	}
	return nil
}

func (macSystem) Start(a App, proxy, data string) error {
	if a.Kind != "terminal" {
		return open(macOpen(a, proxy)...)
	}
	dir := filepath.Join(data, "run")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file := filepath.Join(dir, a.ID+".command")
	if err := os.WriteFile(file, []byte(macTerminal(a, proxy)), 0700); err != nil {
		return err
	}
	return open(file)
}

// ours reports whether a bundle on the desktop was made by Shortcut.
func ours(path string) bool {
	b, err := os.ReadFile(filepath.Join(path, "Contents", "Info.plist"))
	return err == nil && strings.HasSuffix(path, ".app") && strings.Contains(string(b), macBundleID)
}

// iconOf finds the icon file of an application, or "". Applications with
// an asset catalog usually still carry an .icns named after the icon.
func iconOf(app string) string {
	for _, key := range []string{"CFBundleIconFile", "CFBundleIconName"} {
		out, err := exec.Command("/usr/bin/defaults", "read", filepath.Join(app, "Contents", "Info"), key).Output()
		name := strings.TrimSpace(string(out))
		if err != nil || name == "" || strings.ContainsAny(name, "/\n") {
			continue
		}
		if filepath.Ext(name) == "" {
			name += ".icns"
		}
		if file := filepath.Join(app, "Contents", "Resources", name); exists(file) {
			return file
		}
	}
	return ""
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// iconSource is where an app's icon comes from.
func iconSource(a App) string {
	if a.Kind == "terminal" {
		return "/System/Applications/Utilities/Terminal.app"
	}
	return a.Path
}

// What Finder shows for a file, written as TIFF: for applications that
// have no .icns of their own.
const jxaIcon = `function run(argv) {
  ObjC.import("AppKit");
  var image = $.NSWorkspace.sharedWorkspace.iconForFile(argv[0]);
  image.setSize($.NSMakeSize(128, 128));
  return image.TIFFRepresentation.writeToFileAtomically(argv[1], true);
}`

func (macSystem) Icon(a App) ([]byte, error) {
	dir, err := os.MkdirTemp("", "launcher-icon")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	source := iconSource(a)
	from := iconOf(source)
	if from == "" {
		from = filepath.Join(dir, "icon.tiff")
		if err := exec.Command("/usr/bin/osascript", "-l", "JavaScript", "-e", jxaIcon, source, from).Run(); err != nil {
			return nil, err
		}
	}
	png := filepath.Join(dir, "icon.png")
	if err := exec.Command("/usr/bin/sips", "-s", "format", "png", "-Z", "128", from, "--out", png).Run(); err != nil {
		return nil, err
	}
	return os.ReadFile(png)
}

func (macSystem) Shortcut(a App, launcher string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	path := filepath.Join(home, "Desktop", macFileName(a.Name)+".app")
	if _, err := os.Lstat(path); err == nil {
		if !ours(path) {
			return "", errors.New("桌面上已有同名的项目：" + filepath.Base(path))
		}
		if err := os.RemoveAll(path); err != nil {
			return "", err
		}
	}
	icon, _ := os.ReadFile(iconOf(iconSource(a)))
	for name, text := range macShortcut(a, launcher, len(icon) > 0) {
		file := filepath.Join(path, name)
		if err := os.MkdirAll(filepath.Dir(file), 0755); err != nil {
			return "", err
		}
		if err := os.WriteFile(file, []byte(text), 0755); err != nil {
			return "", err
		}
	}
	if len(icon) > 0 {
		dir := filepath.Join(path, "Contents", "Resources")
		if err := os.MkdirAll(dir, 0755); err == nil {
			os.WriteFile(filepath.Join(dir, "icon.icns"), icon, 0644)
		}
	}
	return path, nil
}

func (macSystem) Unshortcut(path string) error {
	if _, err := os.Lstat(path); err != nil {
		return err
	}
	if !ours(path) {
		return errors.New("不是本插件创建的快捷方式：" + path)
	}
	return os.RemoveAll(path)
}

// The text is an argument of the script, never part of it.
func dialog(script string, args ...string) error {
	return exec.Command("/usr/bin/osascript", append([]string{"-e", "on run argv", "-e", script, "-e", "end run"}, args...)...).Run()
}

func (macSystem) Alert(text string) {
	dialog(`display alert (item 1 of argv) message (item 2 of argv)`, say("代理启动"), text)
}

func (macSystem) Confirm(text, ok string) bool {
	return dialog(`display dialog (item 1 of argv) with title (item 3 of argv) buttons {item 4 of argv, item 2 of argv} default button 2 cancel button 1 with icon caution`, text, ok, say("代理启动"), say("取消")) == nil
}
