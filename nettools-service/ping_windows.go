package main

import (
	"context"
	"encoding/binary"
	"net/netip"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	iphlpapi    = windows.NewLazySystemDLL("iphlpapi.dll")
	createFile  = iphlpapi.NewProc("IcmpCreateFile")
	sendEcho    = iphlpapi.NewProc("IcmpSendEcho")
	closeHandle = iphlpapi.NewProc("IcmpCloseHandle")
)

const ipRequestTimedOut = 11010

// echoReply is ICMP_ECHO_REPLY up to the fields read here.
type echoReply struct {
	Address uint32
	Status  uint32
	RTT     uint32
}

// icmpEcho uses the system's own ping call, which needs no privileges. It
// handles IPv4; IPv6 hosts are measured over TCP.
func icmpEcho(ctx context.Context, ip netip.Addr, timeout time.Duration) (time.Duration, error) {
	if !ip.Is4() || sendEcho.Find() != nil {
		return 0, errNoICMP
	}
	h, _, _ := createFile.Call()
	if windows.Handle(h) == windows.InvalidHandle {
		return 0, errNoICMP
	}
	defer closeHandle.Call(h)
	a := ip.As4()
	data := make([]byte, 32)
	reply := make([]byte, 256)
	start := time.Now()
	n, _, err := sendEcho.Call(h, uintptr(binary.LittleEndian.Uint32(a[:])), uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), 0,
		uintptr(unsafe.Pointer(&reply[0])), uintptr(len(reply)), uintptr(timeout.Milliseconds()))
	took := time.Since(start)
	r := (*echoReply)(unsafe.Pointer(&reply[0]))
	if n == 0 {
		if err == windows.Errno(ipRequestTimedOut) || took >= timeout {
			return 0, context.DeadlineExceeded
		}
		return 0, windows.WSAEHOSTUNREACH
	}
	if r.Status == ipRequestTimedOut {
		return 0, context.DeadlineExceeded
	}
	if r.Status != 0 {
		return 0, windows.WSAEHOSTUNREACH
	}
	// The system rounds to milliseconds; the clock here is finer.
	return took, nil
}
