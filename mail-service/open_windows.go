package main

import (
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func openPage(address string) error {
	p, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return err
	}
	verb, _ := windows.UTF16PtrFromString("open")
	return windows.ShellExecute(0, verb, p, nil, nil, windows.SW_SHOWNORMAL)
}

func reveal(path string) error {
	c := exec.Command("explorer.exe")
	// Explorer reads its command line itself; a path has no quotes.
	c.SysProcAttr = &syscall.SysProcAttr{CmdLine: `explorer.exe /select,"` + path + `"`}
	if err := c.Start(); err != nil {
		return err
	}
	go c.Wait()
	return nil
}

// markDownloaded tells Windows that the file came from elsewhere, so that
// it warns before running a program.
func markDownloaded(path string) {
	os.WriteFile(path+":Zone.Identifier", []byte("[ZoneTransfer]\r\nZoneId=3\r\n"), 0600)
}
