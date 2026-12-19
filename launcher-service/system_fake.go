//go:build fake

package main

import "os"

// Built with -tags fake for the view tests, which run on any system.
func newSystem() System {
	return &fakeSystem{dir: os.Getenv("ANYPATH_DATA")}
}
