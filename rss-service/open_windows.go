package main

import "golang.org/x/sys/windows"

func openPage(address string) error {
	p, err := windows.UTF16PtrFromString(address)
	if err != nil {
		return err
	}
	verb, _ := windows.UTF16PtrFromString("open")
	return windows.ShellExecute(0, verb, p, nil, nil, windows.SW_SHOWNORMAL)
}
