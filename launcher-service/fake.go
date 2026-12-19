package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// fakeSystem stands in for Windows and macOS in tests: it starts nothing
// and writes what it was asked to do to <dir>/fake.log. Applications run
// when <dir>/fake-running lists their command lines; <dir>/fake-installed.json
// is what is installed.
type fakeSystem struct {
	dir string
	// answer is what Confirm returns.
	answer bool
}

func (f *fakeSystem) log(format string, args ...any) {
	file, err := os.OpenFile(filepath.Join(f.dir, "fake.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err == nil {
		fmt.Fprintf(file, format+"\n", args...)
		file.Close()
	}
}

func (f *fakeSystem) Installed() ([]Found, error) {
	var out []Found
	b, err := os.ReadFile(filepath.Join(f.dir, "fake-installed.json"))
	if err != nil {
		return nil, nil
	}
	return out, json.Unmarshal(b, &out)
}

func (f *fakeSystem) Chromium(path, args string) bool {
	return strings.Contains(strings.ToLower(path), "electron")
}

func (f *fakeSystem) Running(a App) ([]string, error) {
	b, err := os.ReadFile(filepath.Join(f.dir, "fake-running"))
	if err != nil {
		return nil, nil
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n"), nil
}

func (f *fakeSystem) Quit(a App) error {
	f.log("quit %s", a.Name)
	return os.Remove(filepath.Join(f.dir, "fake-running"))
}

func (f *fakeSystem) Start(a App, proxy, data string) error {
	f.log("start %s %s flag=%v env=%v", a.Name, proxy, a.Flag, a.Env)
	return nil
}

func (f *fakeSystem) Shortcut(a App, launcher string) (string, error) {
	dir := filepath.Join(f.dir, "desktop")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, a.Name+"（代理）.lnk")
	return path, os.WriteFile(path, []byte(launcher+" run "+a.ID), 0600)
}

func (f *fakeSystem) Unshortcut(path string) error {
	if filepath.Dir(path) != filepath.Join(f.dir, "desktop") {
		return errors.New("不是本插件创建的快捷方式")
	}
	return os.Remove(path)
}

// A 1x1 PNG; applications named 无图标 have none.
var fakeIcon, _ = base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")

func (f *fakeSystem) Icon(a App) ([]byte, error) {
	f.log("icon %s", a.Name)
	if a.Name == "无图标" {
		return nil, errors.New("没有图标")
	}
	return fakeIcon, nil
}

func (f *fakeSystem) Alert(text string) { f.log("alert %s", text) }

func (f *fakeSystem) Confirm(text, ok string) bool {
	f.log("confirm %s", text)
	return f.answer
}
