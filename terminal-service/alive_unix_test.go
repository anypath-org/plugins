//go:build !windows

package main

import (
	"strconv"
	"syscall"
)

func alive(pid string) bool {
	n, _ := strconv.Atoi(pid)
	return n > 0 && syscall.Kill(n, 0) == nil
}
