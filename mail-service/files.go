package main

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
)

var reserved = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)`)

// safeName makes a file name of one a stranger chose: no folders, nothing
// Windows refuses, nothing that hides the real extension.
func safeName(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case strings.ContainsRune(`/\:*?"<>|`, r) || unicode.IsControl(r):
			return '_'
		case unicode.Is(unicode.Cf, r): // direction marks and the like
			return -1
		}
		return r
	}, s)
	s = strings.TrimLeft(strings.TrimRight(s, ". "), " .")
	ext := filepath.Ext(s)
	if len([]rune(ext)) > 16 {
		ext = ""
	}
	base := []rune(strings.TrimSuffix(s, ext))
	// File systems count bytes: 255 at most, 3 for a Chinese character.
	for len(string(base))+len(ext) > 200 {
		base = base[:len(base)-1]
	}
	s = strings.TrimSpace(string(base)) + ext
	if s == "" {
		s = "附件"
	}
	if reserved.MatchString(s) {
		s = "_" + s
	}
	return s
}

// saveFile writes a new file into dir, numbered if the name is taken.
func saveFile(dir, name string, data []byte) (string, error) {
	name = safeName(name)
	ext := filepath.Ext(name)
	for i := 1; i < 1000; i++ {
		n := name
		if i > 1 {
			n = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), i, ext)
		}
		path := filepath.Join(dir, n)
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("无法保存到 %s：%w", dir, err)
		}
		_, err = f.Write(data)
		if e := f.Close(); err == nil {
			err = e
		}
		if err != nil {
			os.Remove(path)
			return "", fmt.Errorf("无法保存附件：%w", err)
		}
		markDownloaded(path)
		return path, nil
	}
	return "", errors.New("同名文件太多")
}

// webAddress accepts pages only: other schemes start programs.
func webAddress(s string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(s))
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || len(s) > 8000 {
		return "", errors.New("不能打开这个链接")
	}
	return u.String(), nil
}
