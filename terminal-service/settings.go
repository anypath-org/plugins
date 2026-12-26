package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Command is one the user keeps at hand.
type Command struct {
	Name    string `json:"name"`
	Command string `json:"command"`
	Mode    string `json:"mode"` // type, run or tab: a new one
	Dir     string `json:"dir,omitempty"`
	Proxy   bool   `json:"proxy,omitempty"`
}

// Settings are kept in <data>/settings.json.
type Settings struct {
	Shell    string    `json:"shell"` // "" for the first
	Dir      string    `json:"dir"`   // "" for home
	Proxy    string    `json:"proxy"` // "" for the client's
	Theme    string    `json:"theme"` // of the view; "" for AnyPath's
	Font     int       `json:"font"`
	Notify   bool      `json:"notify"`
	After    int       `json:"after"` // seconds a command runs before its end is told
	Save     string    `json:"save"`  // where downloads go; "" for the usual folder
	Commands []Command `json:"commands"`
	Hosts    []Host    `json:"hosts"`
}

func defaults() Settings {
	return Settings{Font: 14, Notify: true, After: 10, Commands: []Command{}, Hosts: []Host{}}
}

func loadSettings(file string) Settings {
	s := defaults()
	b, err := os.ReadFile(file)
	if err != nil {
		return s
	}
	if json.Unmarshal(b, &s) != nil || s.check() != nil {
		os.Rename(file, file+".broken")
		return defaults()
	}
	return s
}

func (s *Settings) check() error {
	var err error
	if s.Proxy, err = proxyAddress(s.Proxy); err != nil {
		return err
	}
	if s.Font < 8 || s.Font > 40 {
		return errors.New("字号应在 8 到 40 之间")
	}
	if len(s.Theme) > 32 {
		return errors.New("配色无效")
	}
	if s.After < 1 || s.After > 3600 {
		return errors.New("提醒时间应在 1 到 3600 秒之间")
	}
	if s.Save != "" && !filepath.IsAbs(s.Save) {
		return errors.New("保存位置无效")
	}
	if len(s.Commands) > 100 {
		return errors.New("最多保存 100 条常用命令")
	}
	if s.Commands == nil {
		s.Commands = []Command{}
	}
	for i := range s.Commands {
		c := &s.Commands[i]
		c.Name, c.Command = strings.TrimSpace(c.Name), strings.TrimSpace(strings.ReplaceAll(c.Command, "\r\n", "\n"))
		if c.Command == "" || len(c.Command) > 8000 || len([]rune(c.Name)) > 64 {
			return errors.New("命令不能为空，名称最多 64 个字符")
		}
		if c.Mode != "type" && c.Mode != "run" && c.Mode != "tab" {
			return errors.New("请选择使用方式")
		}
		if c.Mode != "tab" {
			c.Dir, c.Proxy = "", false
		}
	}
	if len(s.Hosts) > 200 {
		return errors.New("最多保存 200 台服务器")
	}
	if s.Hosts == nil {
		s.Hosts = []Host{}
	}
	for i := range s.Hosts {
		if err := s.Hosts[i].check(); err != nil {
			return err
		}
	}
	return nil
}

func (s Settings) save(file string) error {
	b, _ := json.MarshalIndent(s, "", " ")
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", b, 0600); err != nil {
		return errors.New("无法保存设置：" + err.Error())
	}
	return os.Rename(file+".tmp", file)
}

func newID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func spoken(d time.Duration) string {
	s := int(d.Round(time.Second).Seconds())
	switch {
	case s < 60:
		return fmt.Sprintf("%d 秒", s)
	case s < 3600:
		return fmt.Sprintf("%d 分 %d 秒", s/60, s%60)
	}
	return fmt.Sprintf("%d 小时 %d 分", s/3600, s/60%60)
}

// webAddress accepts pages only: other schemes start programs.
func webAddress(s string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(s))
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || len(s) > 8000 {
		return "", errors.New("不能打开这个链接")
	}
	return u.String(), nil
}

// macLocale turns the region of macOS (zh-Hans_CN, en_US@rg=…) into the name
// of a locale that exists.
func macLocale(s string, exists func(string) bool) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "@")
	lang, region, _ := strings.Cut(s, "_")
	lang, _, _ = strings.Cut(lang, "-")
	if n := lang + "_" + region + ".UTF-8"; lang != "" && region != "" && !strings.ContainsAny(n, `/\`) && exists(n) {
		return n
	}
	return "en_US.UTF-8"
}
