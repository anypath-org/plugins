//go:build !windows

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"net"
	"net/netip"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
	"golang.org/x/net/ipv6"
)

// icmpEcho uses ICMP datagram sockets, which need no privileges on macOS
// and on Linux where net.ipv4.ping_group_range allows them.
func icmpEcho(ctx context.Context, ip netip.Addr, timeout time.Duration) (time.Duration, error) {
	network, listen, proto := "udp4", "0.0.0.0", 1
	var kind, answer icmp.Type = ipv4.ICMPTypeEcho, ipv4.ICMPTypeEchoReply
	if ip.Is6() {
		network, listen, proto = "udp6", "::", 58
		kind, answer = ipv6.ICMPTypeEchoRequest, ipv6.ICMPTypeEchoReply
	}
	c, err := icmp.ListenPacket(network, listen)
	if err != nil {
		return 0, errNoICMP
	}
	defer c.Close()
	// The kernel may change the id, so replies are known by their data.
	data := make([]byte, 32)
	rand.Read(data)
	b, err := (&icmp.Message{Type: kind, Body: &icmp.Echo{ID: 1, Seq: 1, Data: data}}).Marshal(nil)
	if err != nil {
		return 0, err
	}
	start := time.Now()
	c.SetDeadline(start.Add(timeout))
	if _, err := c.WriteTo(b, &net.UDPAddr{IP: ip.AsSlice(), Zone: ip.Zone()}); err != nil {
		return 0, err
	}
	in := make([]byte, 1500)
	for {
		n, _, err := c.ReadFrom(in)
		if err != nil {
			return 0, err
		}
		took := time.Since(start)
		m, err := icmp.ParseMessage(proto, in[:n])
		if err != nil || m.Type != answer {
			continue
		}
		if e, ok := m.Body.(*icmp.Echo); ok && bytes.Equal(e.Data, data) {
			return took, nil
		}
	}
}
