package main

import (
	"regexp"
	"testing"
)

func TestSay(t *testing.T) {
	if got := say("没有这个共享"); got != "没有这个共享" {
		t.Fatal(got)
	}
	speaksEnglish.Store(true)
	defer speaksEnglish.Store(false)
	for text, want := range map[string]string{
		"没有这个共享":        "No such share",
		"本机文件夹不存在：/a：b": "The folder here does not exist: /a：b",
		"mine":          "mine",
	} {
		if got := say(text); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
	if got := say(usage); regexp.MustCompile(`\p{Han}`).MatchString(got) {
		t.Error(got)
	}
}
