package main

import (
	"regexp"
	"testing"
)

func TestSay(t *testing.T) {
	if got := say("每 1 分钟"); got != "每 1 分钟" {
		t.Fatal(got)
	}
	speaksEnglish.Store(true)
	defer speaksEnglish.Store(false)
	for text, want := range map[string]string{
		"每 1 分钟": "Every 1 minute",
		"请填写密码":  "Enter: Password",
		"mine":   "mine",
	} {
		if got := say(text); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
	if got := say(usage); regexp.MustCompile(`\p{Han}`).MatchString(got) {
		t.Error(got)
	}
}
