package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/http/httpproxy"
)

// The host hands the program the proxy to use in the environment. Without
// one there is only the direct route.
var proxyOf = httpproxy.FromEnvironment().ProxyFunc()

func proxyURL() *url.URL {
	u, _ := proxyOf(&url.URL{Scheme: "https", Host: "www.example.com"})
	return u
}

// proxyAddress is the proxy without its password, or "".
func proxyAddress() string {
	u := proxyURL()
	if u == nil {
		return ""
	}
	return u.Host
}

var dialer = &net.Dialer{Timeout: 8 * time.Second}

// client makes every request on a new connection of the chosen route.
// Replaced in tests.
var client = func(proxy bool) *http.Client {
	tr := &http.Transport{DialContext: dialer.DialContext, TLSHandshakeTimeout: 8 * time.Second, ResponseHeaderTimeout: 10 * time.Second, DisableKeepAlives: true, MaxIdleConnsPerHost: 8}
	if proxy {
		tr.Proxy = http.ProxyURL(proxyURL())
	}
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

const agent = "Mozilla/5.0 (AnyPath network tools)"

func get(ctx context.Context, c *http.Client, address string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", agent)
	return c.Do(req)
}

func webAddress(text string) (string, error) {
	text = strings.TrimSpace(text)
	if text != "" && !strings.Contains(text, "://") {
		text = "https://" + text
	}
	u, err := url.Parse(text)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || len(text) > 500 {
		return "", errors.New("网址无效：" + text)
	}
	return u.String(), nil
}

// reason says in a few words why a connection failed.
func reason(err error) string {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var timeout net.Error
	switch {
	case err == nil:
		return ""
	case errors.As(err, &dns):
		if dns.IsNotFound {
			return "没有这个域名"
		}
		return "域名解析失败"
	case errors.As(err, &cert):
		return "证书无效"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return "超时"
	case errors.Is(err, syscall.ECONNREFUSED), strings.Contains(err.Error(), "refused"):
		if strings.Contains(err.Error(), "proxyconnect") {
			return "代理没有运行"
		}
		return "拒绝连接"
	case errors.Is(err, syscall.ECONNRESET), strings.Contains(err.Error(), "reset"), strings.Contains(err.Error(), "forcibly"), strings.Contains(err.Error(), "EOF"):
		return "连接被中断"
	case strings.Contains(err.Error(), "unreachable"), strings.Contains(err.Error(), "no route"):
		return "网络不可达"
	case strings.Contains(err.Error(), "proxyconnect"), strings.Contains(err.Error(), "Bad Gateway"), strings.Contains(err.Error(), "Service Unavailable"):
		return "代理连不上"
	}
	return "连接失败"
}

type Visit struct {
	MS     int64  `json:"ms"` // until the first byte, with resolving, connecting and TLS
	Status int    `json:"status"`
	Error  string `json:"error,omitempty"`
}

func visit(ctx context.Context, proxy bool, address string) Visit {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	start := time.Now()
	resp, err := get(ctx, client(proxy), address)
	if err != nil {
		return Visit{Error: reason(err)}
	}
	resp.Body.Close()
	return Visit{MS: max(1, time.Since(start).Milliseconds()), Status: resp.StatusCode}
}

type Exit struct {
	IP      string `json:"ip"`
	Country string `json:"country,omitempty"` // two letters
	Where   string `json:"where,omitempty"`
}

// exitIP asks a site in China or abroad which address it sees: rules often
// send the two on different ways.
func exitIP(ctx context.Context, proxy bool, place string) (*Exit, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	address := map[string]string{"cn": "https://myip.ipip.net/json", "world": "https://www.cloudflare.com/cdn-cgi/trace"}[place]
	if address == "" {
		return nil, errors.New("请求无效")
	}
	resp, err := get(ctx, client(proxy), address)
	if err != nil {
		return nil, errors.New(reason(err))
	}
	defer resp.Body.Close()
	body := io.LimitReader(resp.Body, 16<<10)
	out := &Exit{}
	if place == "cn" {
		var r struct {
			Data struct {
				IP       string   `json:"ip"`
				Location []string `json:"location"`
			} `json:"data"`
		}
		json.NewDecoder(body).Decode(&r)
		out.IP = r.Data.IP
		last := ""
		for _, part := range r.Data.Location {
			if part != "" && part != last {
				out.Where = strings.TrimSpace(out.Where + " " + part)
			}
			last = part
		}
	} else {
		for sc := bufio.NewScanner(body); sc.Scan(); {
			k, v, _ := strings.Cut(sc.Text(), "=")
			switch k {
			case "ip":
				out.IP = v
			case "loc":
				out.Country = v
			}
		}
	}
	if net.ParseIP(out.IP) == nil {
		return nil, errors.New("查询服务没有正常回答")
	}
	return out, nil
}
