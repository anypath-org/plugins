package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	"golang.org/x/net/idna"
	"golang.org/x/text/encoding/simplifiedchinese"
)

// Place is what is known about an address.
type Place struct {
	IP      string   `json:"ip"`
	All     []string `json:"all"`            // every address of the domain asked for
	Note    string   `json:"note,omitempty"` // not a public address: what it is
	Country string   `json:"country,omitempty"`
	Region  string   `json:"region,omitempty"`
	City    string   `json:"city,omitempty"`
	Carrier string   `json:"carrier,omitempty"` // in China, as "电信"
	ISP     string   `json:"isp,omitempty"`
	Org     string   `json:"org,omitempty"`
	ASN     int      `json:"asn,omitempty"`
	Kind    string   `json:"kind,omitempty"` // hosting, isp, business, education…
	Name    string   `json:"name,omitempty"` // reverse resolving
}

var special = []struct {
	netip.Prefix
	note string
}{
	{fakeRange, "这是代理软件给的虚拟地址，不是真实结果"},
	{netip.MustParsePrefix("100.64.0.0/10"), "这是运营商内部的共享地址，Tailscale 等组网软件也用它"},
	{netip.MustParsePrefix("0.0.0.0/8"), "这是保留地址，不在公网上使用"},
	{netip.MustParsePrefix("192.0.0.0/24"), "这是保留地址，不在公网上使用"},
	{netip.MustParsePrefix("192.0.2.0/24"), "这是保留地址，不在公网上使用"},
	{netip.MustParsePrefix("198.51.100.0/24"), "这是保留地址，不在公网上使用"},
	{netip.MustParsePrefix("203.0.113.0/24"), "这是保留地址，不在公网上使用"},
	{netip.MustParsePrefix("240.0.0.0/4"), "这是保留地址，不在公网上使用"},
	{netip.MustParsePrefix("2001:db8::/32"), "这是保留地址，不在公网上使用"},
}

// notPublic says why an address has no place, or "".
func notPublic(ip netip.Addr) string {
	switch {
	case ip.IsLoopback():
		return "这是本机地址"
	case ip.IsPrivate(), ip.IsLinkLocalUnicast():
		return "这是局域网地址"
	case ip.IsMulticast():
		return "这是组播地址"
	case ip.IsUnspecified():
		return "这是保留地址，不在公网上使用"
	}
	for _, s := range special {
		if s.Contains(ip) {
			return s.note
		}
	}
	return ""
}

// Replaced in tests.
var reverse = func(ctx context.Context, ip string) string {
	list, err := net.DefaultResolver.LookupAddr(ctx, ip)
	if err != nil || len(list) == 0 {
		return ""
	}
	return strings.TrimSuffix(list[0], ".")
}

// ipInfo finds place and network of an address, or of a domain's first one.
func ipInfo(ctx context.Context, text, language string) (*Place, error) {
	host, _, err := target(text)
	if err != nil {
		return nil, errors.New("请输入 IP 或域名")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out := &Place{All: []string{}}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		name, err := idna.Lookup.ToASCII(host)
		if err != nil {
			return nil, errors.New("请输入 IP 或域名")
		}
		list, err := resolve(ctx, name)
		if err != nil {
			return nil, errors.New(reason(err))
		}
		if len(list) == 0 {
			return nil, errors.New("域名解析失败")
		}
		for i := range list {
			list[i] = list[i].Unmap()
		}
		// IPv4 first: more is known about those.
		slices.SortStableFunc(list, func(a, b netip.Addr) int { return a.BitLen() - b.BitLen() })
		list = slices.Compact(list)
		ip = list[0]
		for _, a := range list[:min(len(list), 12)] {
			out.All = append(out.All, a.String())
		}
	}
	ip = ip.Unmap().WithZone("")
	out.IP = ip.String()
	if out.Note = notPublic(ip); out.Note != "" {
		return out, nil
	}
	name := make(chan string, 1)
	go func() {
		ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		name <- reverse(ctx, out.IP)
	}()
	// The second knows districts and carriers in China better, and only
	// IPv4 and Chinese.
	china := make(chan [2]string, 1)
	go func() {
		if !ip.Is4() {
			china <- [2]string{}
			return
		}
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		china <- chinaPlace(ctx, out.IP)
	}()
	err = world(ctx, out, language)
	local := <-china
	out.Name = <-name
	if err != nil && local[0] == "" {
		return nil, err
	}
	if err != nil {
		out.Country = "CN"
	}
	if out.Country == "CN" && local[0] != "" {
		out.Carrier = local[1]
		if language != "en" || out.Region == "" {
			out.Region, out.City = local[0], ""
		}
	}
	if out.City == out.Region {
		out.City = ""
	}
	return out, nil
}

// world asks ipwho.is, which allows 1000 questions a day from an address
// without a key. When it cannot be reached directly, the proxy may.
func world(ctx context.Context, out *Place, language string) error {
	if language != "en" {
		language = "zh-CN"
	}
	address := "https://ipwho.is/" + url.PathEscape(out.IP) + "?fields=success,country_code,region,city,connection&lang=" + language
	try, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	resp, err := get(try, client(false), address)
	if err != nil && proxyAddress() != "" {
		resp, err = get(ctx, client(true), address)
	}
	if err != nil {
		return errors.New(reason(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode == 429 {
		return errors.New("今天查得太多，查询服务暂时不再回答，明天再试")
	}
	var r struct {
		Success    bool   `json:"success"`
		Country    string `json:"country_code"`
		Region     string `json:"region"`
		City       string `json:"city"`
		Connection struct {
			ASN  int    `json:"asn"`
			Org  string `json:"org"`
			ISP  string `json:"isp"`
			Type string `json:"type"`
		} `json:"connection"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&r) != nil {
		return errors.New("查询服务没有正常回答")
	}
	if !r.Success {
		return errors.New("查询服务没有这个地址的资料")
	}
	c := r.Connection
	out.Country, out.Region, out.City = r.Country, r.Region, r.City
	out.ASN, out.Org, out.ISP, out.Kind = c.ASN, c.Org, c.ISP, c.Type
	return nil
}

// chinaPlace gives place and carrier, as "江苏省南京市" and "电信", or nothing
// for an address abroad.
func chinaPlace(ctx context.Context, ip string) (out [2]string) {
	resp, err := get(ctx, client(false), "https://whois.pconline.com.cn/ipJson.jsp?json=true&ip="+ip)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	var r struct {
		Province string `json:"pro"`
		City     string `json:"city"`
		Addr     string `json:"addr"`
	}
	body := simplifiedchinese.GBK.NewDecoder().Reader(io.LimitReader(resp.Body, 16<<10))
	if json.NewDecoder(body).Decode(&r) != nil || r.Province == "" || len(r.Addr) > 100 {
		return
	}
	out[0] = r.Province
	if r.City != r.Province {
		out[0] += r.City
	}
	if _, carrier, ok := strings.Cut(strings.TrimSpace(r.Addr), " "); ok {
		out[1] = strings.TrimSpace(carrier)
	}
	return
}
