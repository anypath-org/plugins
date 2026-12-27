package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type Pong struct {
	Address string  `json:"address"`
	Way     string  `json:"way"` // "ICMP" or "TCP 443"
	MS      float64 `json:"ms"`
	Error   string  `json:"error,omitempty"`
}

const pingTimeout = 3 * time.Second

// errNoICMP: this system does not let the program send ICMP.
var errNoICMP = errors.New("icmp not available")

// Replaced in tests.
var (
	echo    = icmpEcho
	resolve = func(ctx context.Context, host string) ([]netip.Addr, error) {
		return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	}
)

// target splits what the user wrote into a host and an optional port. A
// pasted address of a page is fine too.
func target(text string) (host string, port int, err error) {
	text = strings.TrimSpace(text)
	if _, rest, ok := strings.Cut(text, "://"); ok {
		text = rest
	}
	text, _, _ = strings.Cut(text, "/")
	host = strings.Trim(text, "[]")
	if h, p, e := net.SplitHostPort(text); e == nil {
		n, e := strconv.Atoi(p)
		if e != nil || n < 1 || n > 65535 {
			return "", 0, errors.New("端口无效")
		}
		host, port = h, n
	}
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t@?#") {
		return "", 0, errors.New("请输入域名或 IP，可以带端口")
	}
	return host, port, nil
}

// ping measures once. The view asks again every second, so it ends with it.
func ping(ctx context.Context, text string) (*Pong, error) {
	host, port, err := target(text)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 2*pingTimeout)
	defer cancel()
	ip, err := netip.ParseAddr(host)
	if err != nil {
		list, err := resolve(ctx, host)
		if err != nil || len(list) == 0 {
			if err == nil {
				err = errors.New("no address")
			}
			return &Pong{Error: reason(err)}, nil
		}
		ip = list[0]
		for _, a := range list {
			if a.Unmap().Is4() {
				ip = a
				break
			}
		}
	}
	ip = ip.Unmap()
	out := &Pong{Address: ip.String(), Way: "ICMP"}
	if port == 0 {
		took, err := echo(ctx, ip, pingTimeout)
		if !errors.Is(err, errNoICMP) {
			out.MS = took.Seconds() * 1000
			out.Error = reason(err)
			return out, nil
		}
		port = 443
	}
	out.Way = "TCP " + strconv.Itoa(port)
	d := net.Dialer{Timeout: pingTimeout}
	start := time.Now()
	c, err := d.DialContext(ctx, "tcp", netip.AddrPortFrom(ip, uint16(port)).String())
	took := time.Since(start)
	if err == nil {
		c.Close()
	}
	out.MS = took.Seconds() * 1000
	out.Error = reason(err)
	// A refusal is an answer: the host is there, the port is not open.
	if errors.Is(err, syscall.ECONNREFUSED) {
		out.Error = "端口没有开放"
	}
	return out, nil
}
