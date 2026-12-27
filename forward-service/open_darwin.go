package main

import "os/exec"

func openPage(address string) error { return exec.Command("/usr/bin/open", address).Run() }
