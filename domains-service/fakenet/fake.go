// Package fakenet plays the registries and the price service for tests.
// What it answers follows from the name: taken… is taken, broken… gets a
// gateway's page, reserved… is reserved, everything else is free.
package fakenet

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type Net struct {
	mu         sync.Mutex
	Asked      []string // every host with what it was asked
	PricesDown bool
	Cut        int // hang up on this many WHOIS connections
	open, most int
}

func (n *Net) note(s string) { n.mu.Lock(); n.Asked = append(n.Asked, s); n.mu.Unlock() }

// Set changes n while it is in use.
func (n *Net) Set(f func()) { n.mu.Lock(); defer n.mu.Unlock(); f() }

func (n *Net) Log() []string { n.mu.Lock(); defer n.mu.Unlock(); return append([]string{}, n.Asked...) }

// Most is the highest number of WHOIS connections there were at one time.
func (n *Net) Most() int { n.mu.Lock(); defer n.mu.Unlock(); return n.most }

func (n *Net) RoundTrip(r *http.Request) (*http.Response, error) {
	n.note(r.URL.Host + " " + r.URL.RequestURI())
	answer := func(status int, kind, body string) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {kind}}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
	}
	if r.URL.Host == "www.nazhumi.com" {
		n.mu.Lock()
		down := n.PricesDown
		n.mu.Unlock()
		if down {
			return answer(502, "text/html", "<h1>502</h1>")
		}
		return answer(200, "application/json", Prices(r.URL.Query().Get("domain"), r.URL.Query().Get("registrar")))
	}
	name := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
	switch {
	case strings.HasPrefix(name, "taken"):
		return answer(200, "application/rdap+json", fmt.Sprintf(`{"objectClassName":"domain","ldhName":%q,"status":["client transfer prohibited"],
"events":[{"eventAction":"registration","eventDate":"2019-05-06T12:00:00Z"},{"eventAction":"expiration","eventDate":"2027-05-06T12:00:00Z"}],
"entities":[{"roles":["registrar"],"vcardArray":["vcard",[["version",{},"text","4.0"],["fn",{},"text","Example Registrar, Inc."]]]}]}`, strings.ToUpper(name)))
	case strings.HasPrefix(name, "broken"):
		return answer(404, "text/html", "<h1>404 Not Found</h1>")
	}
	return answer(404, "application/rdap+json", `{"errorCode":404}`)
}

// Prices of three registrars: one cheap at first, one cheap to renew, one
// with a coupon; and the coupons when a registrar is named.
func Prices(suffix, registrar string) string {
	if registrar != "" {
		return `{"code":100,"data":{"promocode":true,"promos":[{"code":"NEW-1","price_cny":9.9,"instruction":"仅限新用户首个域名","endtime":"2027-01-31","limit_count":1,"new_user_only":true}]}}`
	}
	if suffix == "la" {
		return `{"code":100,"data":{"price":[]}}`
	}
	row := func(key, name, web, currency, sign string, rate float64, first, renew any, coupon float64) map[string]any {
		cny := func(v any) any {
			if f, ok := v.(float64); ok {
				return f * rate
			}
			return v
		}
		low := cny(first)
		if coupon > 0 {
			low = coupon
		}
		return map[string]any{"registrar": key, "registrarname": name, "registrarweb": web, "currency": currency, "currencysign": sign,
			"register": first, "register_cny": cny(first), "register_eff_cny": low, "renew": renew, "renew_cny": cny(renew), "renew_eff_cny": cny(renew),
			"transfer": renew, "transfer_cny": cny(renew), "transfer_eff_cny": cny(renew),
			"promocode": map[string]bool{"register": coupon > 0, "renew": false, "transfer": false}, "updatedtime": "2026-12-27 07:00:47"}
	}
	b, _ := json.Marshal(map[string]any{"code": 100, "data": map[string]any{"price": []any{
		row("cheap", "先便宜网", "https://cheap.example/", "cny", "¥", 1, 12.0, 88.5, 0),
		row("steady", "Steady Names", "https://steady.example/x?a=1&b=2", "usd", "$", 7.0, 5.0, 5.0, 0),
		row("coupon", "有券网", "javascript:alert(1)", "cny", "¥", 1, 30.0, 39.0, 9.9),
		row("silent", "不报价网", "https://silent.example/", "cny", "¥", 1, "n/a", "n/a", 0),
	}}})
	return string(b)
}

// Dial connects to a WHOIS server.
func (n *Net) Dial(_ context.Context, server string) (net.Conn, error) {
	here, there := net.Pipe()
	n.mu.Lock()
	n.open++
	n.most = max(n.most, n.open)
	cut := n.Cut > 0
	if cut {
		n.Cut--
	}
	n.mu.Unlock()
	go func() {
		defer func() { n.mu.Lock(); n.open--; n.mu.Unlock(); there.Close() }()
		there.SetDeadline(time.Now().Add(5 * time.Second))
		line, _ := bufio.NewReader(there).ReadString('\n')
		name := strings.TrimSpace(line)
		n.note(server + " " + name)
		if cut {
			return
		}
		io.WriteString(there, whois(server, name))
	}()
	return here, nil
}

func whois(server, name string) string {
	switch {
	case server == "whois.iana.org":
		if name == "kp" {
			return "domain: KP\n"
		}
		return "domain: " + strings.ToUpper(name) + "\nwhois:        whois.nic." + name + "\n"
	case strings.HasPrefix(name, "taken"):
		return "Domain Name: " + name + "\nDomain Status: ok\nSponsoring Registrar: 阿里云计算有限公司（万网）\nName Server: ns1.example.com\nRegistration Time: 2020-01-02 03:04:05\nExpiration Time: 2027-01-20 03:04:05\n"
	case strings.HasPrefix(name, "reserved"):
		return "the Domain Name you apply can not be registered online. Please consult your Domain Name registrar\n"
	case strings.HasPrefix(name, "broken"):
		return "Internal error 17\n"
	}
	return "No matching record.\n"
}
