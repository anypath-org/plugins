// Package sddl stands in for github.com/cloudsoda/sddl, which go-smb2
// imports to read and write Windows security descriptors. The SMB backend of
// rclone never does either, and the original is licensed under the LGPL,
// whose terms for statically linked programs this plugin would have to meet.
// Only the names go-smb2 refers to exist here; every call fails.
package sddl

import "errors"

// ErrUnsupported is the result of every operation.
var ErrUnsupported = errors.New("security descriptors are not supported")

// SecurityDescriptor carries nothing.
type SecurityDescriptor struct{}

// FromBinary always fails.
func FromBinary([]byte) (*SecurityDescriptor, error) { return nil, ErrUnsupported }

// Binary returns nothing.
func (*SecurityDescriptor) Binary() []byte { return nil }
