package main

import (
	"fmt"
	"os/exec"
	"time"

	"golang.org/x/sys/unix"
)

func openPage(address string) error { return exec.Command("/usr/bin/open", address).Run() }

func reveal(path string) error { return exec.Command("/usr/bin/open", "-R", path).Run() }

// markDownloaded has Gatekeeper check the file before it is opened.
func markDownloaded(path string) {
	unix.Setxattr(path, "com.apple.quarantine", []byte(fmt.Sprintf("0081;%x;AnyPath;", time.Now().Unix())), 0)
}
