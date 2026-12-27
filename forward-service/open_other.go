//go:build !windows && !darwin

package main

import "os/exec"

func openPage(address string) error {
	c := exec.Command("xdg-open", address)
	if err := c.Start(); err != nil {
		return err
	}
	go c.Wait()
	return nil
}
