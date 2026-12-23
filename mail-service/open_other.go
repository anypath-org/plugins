//go:build !windows && !darwin

package main

import (
	"os/exec"
	"path/filepath"
)

func openPage(address string) error { return start(exec.Command("xdg-open", address)) }

func reveal(path string) error { return start(exec.Command("xdg-open", filepath.Dir(path))) }

func start(c *exec.Cmd) error {
	if err := c.Start(); err != nil {
		return err
	}
	go c.Wait()
	return nil
}

func markDownloaded(string) {}
