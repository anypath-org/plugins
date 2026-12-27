package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"sort"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/idna"
)

type Answer struct {
	Records []string `json:"records"`
	MS      int64    `json:"ms"`
	Note    string   `json:"note,omitempty"`
	Error   string   `json:"error,omitempty"`
}

var dnsTypes = map[string]dnsmessage.Type{
	"A": dnsmessage.TypeA, "AAAA": dnsmessage.TypeAAAA, "CNAME": dnsmessage.TypeCNAME,
	"MX": dnsmessage.TypeMX, "TXT": dnsmessage.TypeTXT, "NS": dnsmessage.TypeNS,
}

func dnsServer(text string) (string, error) {
	text = strings.TrimSpace(text)
	if ip, err := netip.ParseAddr(strings.Trim(text, "[]")); err == nil {
		return ip.String(), nil
	}
	if at, err := netip.ParseAddrPort(text); err == nil && at.Port() != 0 {
		if at.Port() == 53 {
			return at.Addr().String(), nil
		}
		return at.String(), nil
	}
	return "", errors.New("解析服务器要写 IP 地址，如 223.5.5.5")
}

func hostName(text string) (string, error) {
	text = strings.TrimSpace(text)
	if _, rest, ok := strings.Cut(text, "://"); ok {
		text = rest
	}
	text, _, _ = strings.Cut(text, "/")
	if h, _, err := net.SplitHostPort(text); err == nil {
		text = h
	}
	name := strings.TrimSuffix(text, ".")
	// Names such as _dmarc.example.com are not valid host names.
	if !strings.Contains(name, "_") {
		n, err := idna.Lookup.ToASCII(name)
		if err != nil {
			return "", errors.New("域名无效")
		}
		name = n
	}
	if name == "" || len(name) > 253 || strings.ContainsAny(name, " \t@?#") {
		return "", errors.New("域名无效")
	}
	return name, nil
}

// lookup asks one server; "" is the system's own resolving.
func lookup(ctx context.Context, server, text, kind string) (*Answer, error) {
	name, err := hostName(text)
	if err != nil {
		return nil, err
	}
	t, ok := dnsTypes[kind]
	if !ok {
		return nil, errors.New("记录类型无效")
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	start := time.Now()
	var list []string
	if server == "" {
		list, err = askSystem(ctx, name, kind)
	} else {
		if server, err = dnsServer(server); err != nil {
			return nil, err
		}
		if _, e := netip.ParseAddrPort(server); e != nil {
			server = net.JoinHostPort(server, "53")
		}
		list, err = askServer(ctx, server, name, t)
	}
	out := &Answer{Records: list, MS: max(1, time.Since(start).Milliseconds())}
	if out.Records == nil {
		out.Records = []string{}
	}
	var none *net.DNSError
	switch {
	case errors.As(err, &none) && none.IsNotFound:
		out.Note = none.Err
	case err != nil:
		out.Error = reason(err)
		if errors.Is(err, errRefused) {
			out.Error = err.Error()
		}
	}
	// Answers of CNAME chains end in a sorted list, so equal ones look equal.
	sort.Strings(out.Records)
	if n := oddAddress(out.Records); n != "" {
		out.Note = n
	}
	return out, nil
}

var fakeRange = netip.MustParsePrefix("198.18.0.0/15")

// oddAddress points out addresses no public site has.
func oddAddress(list []string) string {
	for _, text := range list {
		ip, err := netip.ParseAddr(text)
		switch {
		case err != nil:
		case fakeRange.Contains(ip):
			return "这是代理软件给的虚拟地址，不是真实结果"
		case ip.IsLoopback(), ip.IsUnspecified():
			return "指向本机，可能被拦截"
		case ip.IsPrivate(), ip.IsLinkLocalUnicast():
			return "这是局域网地址"
		}
	}
	return ""
}

func notFound(why string) error { return &net.DNSError{Err: why, IsNotFound: true} }

var askSystem = func(ctx context.Context, name, kind string) ([]string, error) {
	r := net.DefaultResolver
	out := []string{}
	var err error
	switch kind {
	case "A", "AAAA":
		var ips []netip.Addr
		ips, err = r.LookupNetIP(ctx, map[string]string{"A": "ip4", "AAAA": "ip6"}[kind], name)
		for _, ip := range ips {
			out = append(out, ip.Unmap().String())
		}
	case "CNAME":
		var c string
		c, err = r.LookupCNAME(ctx, name+".")
		if c = strings.TrimSuffix(c, "."); err == nil && c != name {
			out = append(out, c)
		}
	case "MX":
		var list []*net.MX
		list, err = r.LookupMX(ctx, name)
		for _, m := range list {
			out = append(out, fmt.Sprintf("%d %s", m.Pref, strings.TrimSuffix(m.Host, ".")))
		}
	case "TXT":
		out, err = r.LookupTXT(ctx, name)
	case "NS":
		var list []*net.NS
		list, err = r.LookupNS(ctx, name)
		for _, n := range list {
			out = append(out, strings.TrimSuffix(n.Host, "."))
		}
	}
	var d *net.DNSError
	if errors.As(err, &d) && d.IsNotFound || err == nil && len(out) == 0 {
		return nil, notFound("没有这种记录")
	}
	return out, err
}

var errRefused = errors.New("服务器拒绝回答")

// askServer sends one query over UDP, and over TCP when the answer was cut.
var askServer = func(ctx context.Context, server, name string, t dnsmessage.Type) ([]string, error) {
	q, err := dnsmessage.NewName(name + ".")
	if err != nil {
		return nil, errors.New("域名无效")
	}
	id := uint16(rand.Uint32())
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: id, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: q, Type: t, Class: dnsmessage.ClassINET}},
	}
	b, err := m.Pack()
	if err != nil {
		return nil, errors.New("域名无效")
	}
	r, err := exchange(ctx, "udp", server, b, id)
	if err == nil && r.Truncated {
		r, err = exchange(ctx, "tcp", server, b, id)
	}
	if err != nil {
		return nil, err
	}
	switch r.RCode {
	case dnsmessage.RCodeSuccess:
	case dnsmessage.RCodeNameError:
		return nil, notFound("没有这个域名")
	default:
		return nil, errRefused
	}
	out := []string{}
	for _, a := range r.Answers {
		if a.Header.Type != t {
			continue
		}
		switch v := a.Body.(type) {
		case *dnsmessage.AResource:
			out = append(out, netip.AddrFrom4(v.A).String())
		case *dnsmessage.AAAAResource:
			out = append(out, netip.AddrFrom16(v.AAAA).String())
		case *dnsmessage.CNAMEResource:
			out = append(out, strings.TrimSuffix(v.CNAME.String(), "."))
		case *dnsmessage.NSResource:
			out = append(out, strings.TrimSuffix(v.NS.String(), "."))
		case *dnsmessage.MXResource:
			out = append(out, fmt.Sprintf("%d %s", v.Pref, strings.TrimSuffix(v.MX.String(), ".")))
		case *dnsmessage.TXTResource:
			out = append(out, strings.Join(v.TXT, ""))
		}
	}
	if len(out) == 0 {
		return nil, notFound("没有这种记录")
	}
	return out, nil
}

func exchange(ctx context.Context, network, server string, query []byte, id uint16) (*dnsmessage.Message, error) {
	c, err := (&net.Dialer{}).DialContext(ctx, network, server)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	// UDP may lose the question: ask again after two seconds.
	for try := 0; ; try++ {
		wait := time.Now().Add(2 * time.Second)
		if end, ok := ctx.Deadline(); ok && (network == "tcp" || try == 2 || end.Before(wait)) {
			wait = end
		}
		c.SetDeadline(wait)
		m, err := exchangeOnce(c, network, query, id)
		if err == nil || network == "tcp" || try == 2 || ctx.Err() != nil {
			return m, err
		}
		var late net.Error
		if !errors.As(err, &late) || !late.Timeout() {
			return nil, err
		}
	}
}

func exchangeOnce(c net.Conn, network string, query []byte, id uint16) (*dnsmessage.Message, error) {
	if network == "tcp" {
		if _, err := c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(query))), query...)); err != nil {
			return nil, err
		}
		var size [2]byte
		if _, err := io.ReadFull(c, size[:]); err != nil {
			return nil, err
		}
		b := make([]byte, binary.BigEndian.Uint16(size[:]))
		if _, err := io.ReadFull(c, b); err != nil {
			return nil, err
		}
		m := &dnsmessage.Message{}
		return m, m.Unpack(b)
	}
	if _, err := c.Write(query); err != nil {
		return nil, err
	}
	b := make([]byte, 4096)
	for {
		n, err := c.Read(b)
		if err != nil {
			return nil, err
		}
		m := &dnsmessage.Message{}
		if m.Unpack(b[:n]) == nil && m.ID == id && m.Response {
			return m, nil
		}
	}
}
