package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"

	"golang.org/x/net/idna"
)

// Prices come from nazhumi.com (哪煮米), which collects those of many
// registrars and offers them without a key: https://www.nazhumi.com/llms.txt.
// It asks to be named as the source and to be asked the same thing no more
// than every 5 minutes. It is told suffixes only, never a domain.
const priceSource = "https://www.nazhumi.com/api/v1"

// Price for one year in 人民币; nil where the registrar names none.
type Price struct {
	CNY    *float64 `json:"cny"`
	Coupon *float64 `json:"coupon,omitempty"` // with a coupon, when lower
	Text   string   `json:"text,omitempty"`   // in the registrar's currency, unless that is 人民币
}

type Quote struct {
	Key      string `json:"key"`
	Name     string `json:"name"`
	Register Price  `json:"register"`
	Renew    Price  `json:"renew"`
	Transfer Price  `json:"transfer"`
	Updated  string `json:"updated"` // Beijing time
	web      string
}

type Prices struct {
	Quotes []Quote `json:"quotes"`
	Stale  string  `json:"stale,omitempty"` // why these are old
	At     int64   `json:"at"`
}

type Coupon struct {
	Code    string  `json:"code"`
	CNY     float64 `json:"cny"`
	Note    string  `json:"note"`
	Until   string  `json:"until"`
	Limit   int     `json:"limit"`
	NewUser bool    `json:"newUser"`
}

type prices struct {
	http  *http.Client
	slots chan struct{}
	now   func() time.Time

	mu      sync.Mutex
	list    map[string]Prices
	coupons map[string]couponList
	busy    map[string]*sync.Mutex
}

type couponList struct {
	list []Coupon
	at   time.Time
}

func newPrices(client *http.Client) *prices {
	return &prices{http: client, slots: make(chan struct{}, 4), now: time.Now, list: map[string]Prices{}, coupons: map[string]couponList{}, busy: map[string]*sync.Mutex{}}
}

// number is a JSON number or "n/a".
type number struct{ v *float64 }

func (n *number) UnmarshalJSON(b []byte) error {
	var f float64
	if json.Unmarshal(b, &f) == nil && string(b) != "null" && f >= 0 {
		n.v = &f
	}
	return nil
}

func (p *prices) get(ctx context.Context, query url.Values, out any) error {
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	case <-ctx.Done():
		return errors.New("价格服务没有及时回答")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", priceSource+"?"+query.Encode(), nil)
	if err != nil {
		return err
	}
	resp, err := p.http.Do(req)
	if err != nil {
		return errors.New("连不上价格服务")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	var r struct {
		Code int             `json:"code"`
		Data json.RawMessage `json:"data"`
	}
	if err != nil || resp.StatusCode != 200 || json.Unmarshal(body, &r) != nil || r.Code != 100 || json.Unmarshal(r.Data, out) != nil {
		return errors.New("价格服务暂时不可用")
	}
	return nil
}

func ascii(suffix string) string {
	s, _ := idna.ToASCII(suffix)
	return s
}

// of returns what registrars ask for a suffix, read at most once an hour.
func (p *prices) of(ctx context.Context, suffix string) (Prices, error) {
	key := ascii(suffix)
	p.mu.Lock()
	if p.busy[key] == nil {
		p.busy[key] = &sync.Mutex{}
	}
	one := p.busy[key]
	p.mu.Unlock()
	one.Lock()
	defer one.Unlock()

	p.mu.Lock()
	old, have := p.list[key]
	p.mu.Unlock()
	if have && p.now().Sub(time.UnixMilli(old.At)) < time.Hour {
		return old, nil
	}
	var d struct {
		Price []struct {
			Registrar     string          `json:"registrar"`
			Name          string          `json:"registrarname"`
			Web           string          `json:"registrarweb"`
			Sign          string          `json:"currencysign"`
			Currency      string          `json:"currency"`
			Updated       string          `json:"updatedtime"`
			Register      number          `json:"register"`
			Renew         number          `json:"renew"`
			Transfer      number          `json:"transfer"`
			RegisterCNY   number          `json:"register_cny"`
			RenewCNY      number          `json:"renew_cny"`
			TransferCNY   number          `json:"transfer_cny"`
			RegisterLower number          `json:"register_eff_cny"`
			RenewLower    number          `json:"renew_eff_cny"`
			TransferLower number          `json:"transfer_eff_cny"`
			Promo         map[string]bool `json:"promocode"`
		} `json:"price"`
	}
	if err := p.get(ctx, url.Values{"domain": {key}, "order": {"register"}}, &d); err != nil {
		if have {
			old.Stale = err.Error()
			return old, nil
		}
		return Prices{}, err
	}
	out := Prices{Quotes: []Quote{}, At: p.now().UnixMilli()}
	for _, q := range d.Price {
		price := func(own, cny, lower number, promo bool) Price {
			x := Price{CNY: cny.v}
			if promo && lower.v != nil && (cny.v == nil || *lower.v < *cny.v) {
				x.Coupon = lower.v
			}
			if own.v != nil && q.Currency != "cny" {
				b, _ := json.Marshal(*own.v)
				x.Text = q.Sign + string(b)
			}
			return x
		}
		if q.Registrar == "" || q.Name == "" {
			continue
		}
		out.Quotes = append(out.Quotes, Quote{Key: q.Registrar, Name: clip(q.Name, 40), Updated: clip(q.Updated, 20), web: q.Web,
			Register: price(q.Register, q.RegisterCNY, q.RegisterLower, q.Promo["register"]),
			Renew:    price(q.Renew, q.RenewCNY, q.RenewLower, q.Promo["renew"]),
			Transfer: price(q.Transfer, q.TransferCNY, q.TransferLower, q.Promo["transfer"])})
	}
	p.mu.Lock()
	p.list[key] = out
	p.mu.Unlock()
	return out, nil
}

// coupon returns the coupons of a registrar for one kind of order.
func (p *prices) coupon(ctx context.Context, suffix, registrar, order string) ([]Coupon, error) {
	if order != "register" && order != "renew" && order != "transfer" {
		return nil, errors.New("请求无效")
	}
	if _, err := p.quote(ctx, suffix, registrar); err != nil {
		return nil, err
	}
	key := ascii(suffix) + "/" + registrar + "/" + order
	p.mu.Lock()
	old, have := p.coupons[key]
	p.mu.Unlock()
	if have && p.now().Sub(old.at) < 10*time.Minute {
		return old.list, nil
	}
	var d struct {
		Promos []struct {
			Code    string `json:"code"`
			CNY     number `json:"price_cny"`
			Note    string `json:"instruction"`
			Until   string `json:"endtime"`
			Limit   int    `json:"limit_count"`
			NewUser bool   `json:"new_user_only"`
		} `json:"promos"`
	}
	if err := p.get(ctx, url.Values{"domain": {ascii(suffix)}, "registrar": {registrar}, "order": {order}}, &d); err != nil {
		return nil, err
	}
	list := []Coupon{}
	for _, c := range d.Promos {
		if c.CNY.v != nil && len(list) < 20 {
			list = append(list, Coupon{clip(c.Code, 200), *c.CNY.v, clip(c.Note, 300), clip(c.Until, 40), c.Limit, c.NewUser})
		}
	}
	p.mu.Lock()
	p.coupons[key] = couponList{list, p.now()}
	p.mu.Unlock()
	return list, nil
}

func (p *prices) quote(ctx context.Context, suffix, registrar string) (Quote, error) {
	all, err := p.of(ctx, suffix)
	if err != nil {
		return Quote{}, err
	}
	for _, q := range all.Quotes {
		if q.Key == registrar {
			return q, nil
		}
	}
	return Quote{}, errors.New("没有这家注册商的价格")
}

// website of a registrar: from the price list, and never anything but a page.
func (p *prices) website(ctx context.Context, suffix, registrar string) (string, error) {
	q, err := p.quote(ctx, suffix, registrar)
	if err != nil {
		return "", err
	}
	u, err := url.Parse(q.web)
	if err != nil || u.Scheme != "https" && u.Scheme != "http" || u.Host == "" || u.User != nil {
		return "", errors.New("没有这家注册商的网址")
	}
	return u.String(), nil
}
