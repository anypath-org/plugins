//go:build !windows && !darwin && !fake

package main

import "errors"

// The plugin ships programs for Windows and macOS only; this keeps the
// package building elsewhere.
type noSystem struct{}

var errSystem = errors.New("「代理启动」只支持 Windows 和 macOS")

func newSystem() System                               { return noSystem{} }
func (noSystem) Installed() ([]Found, error)          { return nil, errSystem }
func (noSystem) Chromium(string, string) bool         { return false }
func (noSystem) Running(App) ([]string, error)        { return nil, errSystem }
func (noSystem) Quit(App) error                       { return errSystem }
func (noSystem) Start(App, string, string) error      { return errSystem }
func (noSystem) Shortcut(App, string) (string, error) { return "", errSystem }
func (noSystem) Unshortcut(string) error              { return errSystem }
func (noSystem) Alert(string)                         {}
func (noSystem) Confirm(string, string) bool          { return false }

func (noSystem) Icon(App) ([]byte, error) { return nil, errSystem }
