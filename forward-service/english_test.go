package main

import (
	"regexp"
	"testing"
)

func TestSay(t *testing.T) {
	if got := say("已经开放了 127.0.0.1:80"); got != "已经开放了 127.0.0.1:80" {
		t.Fatal(got)
	}
	speaksEnglish.Store(true)
	defer speaksEnglish.Store(false)
	for text, want := range map[string]string{
		"已经开放了 127.0.0.1:80": "127.0.0.1:80 is already open",
		"连不上对方设备":            "The device cannot be reached",
		"mine":               "mine",
	} {
		if got := say(text); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
	if got := say(usage); regexp.MustCompile(`\p{Han}`).MatchString(got) {
		t.Error(got)
	}
}
