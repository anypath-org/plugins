//go:build !linux && !windows && !darwin

package main

import "errors"

// watchTree is not available here: readers check every 60 seconds.
func watchTree(root string, report func(string), failed func(error)) (func(), error) {
	return nil, errors.New("此系统不支持监听文件变化")
}
