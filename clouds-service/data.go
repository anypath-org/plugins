package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// Server is a virtual machine of either cloud.
type Server struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Kind       string   `json:"kind"`   // ecs, swas or gce
	Status     string   `json:"status"` // running, stopped or changing
	Region     string   `json:"region"`
	RegionName string   `json:"regionName,omitempty"`
	Zone       string   `json:"zone,omitempty"`
	Type       string   `json:"type,omitempty"`
	CPU        float64  `json:"cpu,omitempty"`
	Memory     int      `json:"memory,omitempty"` // MiB
	Disk       float64  `json:"disk,omitempty"`   // GiB, of swas
	OS         string   `json:"os,omitempty"`
	Public     []string `json:"public"`
	Private    []string `json:"private"`
	Expires    int64    `json:"expires,omitempty"` // prepaid ones only
	Source     string   `json:"source"`
}

type Balance struct {
	Amount   Money  `json:"amount"`
	Currency string `json:"currency"`
	Time     int64  `json:"time"`
}

// Problem is a source that gave nothing the last time.
type Problem struct {
	Source string `json:"source"`
	Label  string `json:"label"`
	Text   string `json:"text"`
	Since  int64  `json:"since,omitempty"` // the last time it did answer
}

// Period is a month or a day of costs and when it was read.
type Period struct {
	Costs Costs `json:"costs"`
	Read  int64 `json:"read"`
}

// Result is what is known of an account. It is kept in <data>/cache so
// that the page has something to show at once.
type Result struct {
	Servers  []Server          `json:"servers"`
	Balance  *Balance          `json:"balance,omitempty"`
	Months   map[string]Period `json:"months"`
	Days     map[string]Period `json:"days"`
	Problems []Problem         `json:"problems"`
	Read     map[string]int64  `json:"read"`     // by source, the last success
	Checked  int64             `json:"checked"`  // servers were last asked for
	Billed   int64             `json:"billed"`   // costs were last asked for
	Table    string            `json:"table"`    // google: the export in use
	Told     map[string]int64  `json:"told"`     // notifications already sent
	NoExport bool              `json:"noExport"` // google: there is no export
	Busy     bool              `json:"busy"`     // being read now
	BadKey   bool              `json:"badKey"`   // the cloud refuses the key
}

func (r *Result) fill() {
	if r.Servers == nil {
		r.Servers = []Server{}
	}
	if r.Months == nil {
		r.Months = map[string]Period{}
	}
	if r.Days == nil {
		r.Days = map[string]Period{}
	}
	if r.Problems == nil {
		r.Problems = []Problem{}
	}
	if r.Read == nil {
		r.Read = map[string]int64{}
	}
	if r.Told == nil {
		r.Told = map[string]int64{}
	}
}

var beijing = time.FixedZone("CST", 8*3600)

func (a Account) zone() *time.Location {
	if a.Kind == "google" {
		return pacific
	}
	return beijing
}

const (
	serversEvery = time.Hour
	billsEvery   = 6 * time.Hour
	manualBills  = 10 * time.Minute
	retrySoon    = 10 * time.Minute // when the network failed
	dayForm      = "2006-01-02"
	monthForm    = "2006-01"
)

// cloud reads one account, over and over.
type cloud struct {
	s      *Service
	id     string
	file   string
	cancel context.CancelFunc
	done   chan struct{}
	wake   chan struct{}

	mu     sync.Mutex
	result Result
	asked  bool // by the user
	loads  map[string]keptLoad
}

func (s *Service) cacheFile(id string) string {
	return filepath.Join(s.store.data, "cache", id+".json")
}

func (s *Service) start(id string) *cloud {
	c := &cloud{s: s, id: id, file: s.cacheFile(id), done: make(chan struct{}), wake: make(chan struct{}, 1)}
	if b, err := os.ReadFile(c.file); err == nil && json.Unmarshal(b, &c.result) != nil {
		c.result = Result{}
	}
	c.result.fill()
	c.result.Busy = c.result.Checked == 0 // about to be read
	var ctx context.Context
	ctx, c.cancel = context.WithCancel(context.Background())
	go c.run(ctx)
	return c
}

func (c *cloud) stop() {
	c.cancel()
	<-c.done
}

func (c *cloud) refresh() {
	c.mu.Lock()
	c.asked = true
	c.result.Busy = true
	c.mu.Unlock()
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *cloud) view() Result {
	c.mu.Lock()
	defer c.mu.Unlock()
	b, _ := json.Marshal(c.result)
	var r Result
	json.Unmarshal(b, &r)
	r.fill()
	return r
}

// update changes the result and saves it.
func (c *cloud) update(f func(r *Result)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f(&c.result)
	writeFile(c.file, c.result)
}

func (c *cloud) run(ctx context.Context) {
	defer close(c.done)
	for ctx.Err() == nil {
		c.mu.Lock()
		asked := c.asked
		c.asked = false
		c.mu.Unlock()
		c.once(ctx, asked)
		select {
		case <-ctx.Done():
		case <-c.wake:
		case <-time.After(5 * time.Minute): // also soon after sleep
		}
	}
}

func (c *cloud) once(ctx context.Context, asked bool) {
	now := c.s.now()
	c.mu.Lock()
	r := &c.result
	servers := asked || now.UnixMilli()-r.Checked >= serversEvery.Milliseconds()
	gap := billsEvery
	if asked {
		gap = manualBills
	}
	bills := now.UnixMilli()-r.Billed >= gap.Milliseconds()
	r.Busy = servers || bills
	c.mu.Unlock()
	if !servers && !bills {
		return
	}
	defer func() {
		c.mu.Lock()
		c.result.Busy = c.asked
		c.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	a, err := c.s.store.Get(c.id)
	var secret string
	if err == nil {
		secret, err = c.s.store.Secret(c.id)
	}
	if err != nil {
		c.update(func(r *Result) { r.problem("key", "云账号", err, now) })
		return
	}
	client := c.s.client(c.s.store.Snapshot().Direct[c.id])
	var read reader
	if a.Kind == "google" {
		read = c.google(client, a, secret)
	} else {
		read = c.aliyun(client, a, secret)
	}
	if err := read.check(ctx); err != nil {
		if ctx.Err() == nil {
			c.update(func(r *Result) {
				r.problem("key", "云账号", err, now)
				r.BadKey = isBadKey(err)
				r.Checked = now.UnixMilli()
				if !r.BadKey {
					r.Checked -= (serversEvery - retrySoon).Milliseconds()
				}
			})
		}
		return
	}
	c.update(func(r *Result) { r.solved("key", now); r.BadKey = false })
	fresh := map[string]bool{} // what this round really read
	if servers {
		parts := read.servers(ctx)
		if ctx.Err() != nil {
			return
		}
		c.update(func(r *Result) { r.take(parts, now); r.Checked = now.UnixMilli() })
		if read.balance != nil {
			b, err := read.balance(ctx)
			c.update(func(r *Result) {
				if err != nil {
					r.problem("balance", "账户余额", err, now)
					return
				}
				fresh["balance"] = true
				b.Time = now.UnixMilli()
				r.Balance = b
				r.solved("balance", now)
			})
		}
		fresh["servers"] = true
	}
	if bills {
		err := read.bills(ctx, now)
		if ctx.Err() != nil {
			return
		}
		c.update(func(r *Result) {
			r.NoExport = errors.Is(err, errNoExport)
			if err != nil && !r.NoExport {
				r.problem("bills", "费用", err, now)
			} else {
				r.solved("bills", now)
				fresh["bills"] = err == nil
			}
			r.Billed = now.UnixMilli()
			if err != nil && !r.NoExport {
				r.Billed -= (billsEvery - time.Hour).Milliseconds()
			}
			r.prune(now.In(a.zone()))
		})
	}
	c.alert(a, fresh, now)
}

type reader struct {
	check   func(context.Context) error
	servers func(context.Context) []part
	balance func(context.Context) (*Balance, error)
	bills   func(context.Context, time.Time) error
}

func (c *cloud) aliyun(client *http.Client, a Account, secret string) reader {
	api := &aliyun{http: client, id: a.Key, secret: secret, intl: a.Site == "intl"}
	return reader{api.check, api.servers, api.balance, func(ctx context.Context, now time.Time) error {
		today := now.In(beijing)
		for _, p := range periods(today) {
			old := c.view()
			have := old.Months
			if len(p) > 7 {
				have = old.Days
			}
			if q, ok := have[p]; ok && !stale(p, q.Read, now, beijing) {
				continue
			}
			costs, err := api.bill(ctx, p)
			if err != nil {
				return err
			}
			c.update(func(r *Result) {
				if len(p) > 7 {
					r.Days[p] = Period{costs, now.UnixMilli()}
				} else {
					r.Months[p] = Period{costs, now.UnixMilli()}
				}
			})
		}
		return nil
	}}
}

func (c *cloud) google(client *http.Client, a Account, secret string) reader {
	key, err := parseGoogleKey(secret)
	api := &google{http: client, key: key}
	return reader{func(ctx context.Context) error {
		if err != nil {
			return err
		}
		return api.check(ctx)
	}, func(ctx context.Context) []part { return api.servers(ctx, a.Projects) }, nil, func(ctx context.Context, now time.Time) error {
		table := a.Table
		if table == "" {
			var err error
			if table, err = api.export(ctx, a.Projects); err != nil {
				return err
			}
		}
		today := now.In(pacific)
		months, days, err := api.bills(ctx, table, firstMonth(today).Format(dayForm))
		if err != nil {
			return err
		}
		c.update(func(r *Result) {
			r.Table = table
			r.Months, r.Days = map[string]Period{}, map[string]Period{}
			for k, v := range months {
				r.Months[k] = Period{v, now.UnixMilli()}
			}
			for k, v := range days {
				r.Days[k] = Period{v, now.UnixMilli()}
			}
		})
		return nil
	}}
}

func firstMonth(today time.Time) time.Time {
	return time.Date(today.Year(), today.Month()-11, 1, 0, 0, 0, 0, today.Location())
}

func firstDay(today time.Time) time.Time {
	return time.Date(today.Year(), today.Month()-1, 1, 0, 0, 0, 0, today.Location())
}

// periods are the twelve months, and the days of this month and the last,
// the most useful first.
func periods(today time.Time) []string {
	list := []string{}
	months := []string{}
	for m := firstMonth(today); !m.After(today); m = m.AddDate(0, 1, 0) {
		months = append(months, m.Format(monthForm))
	}
	slices.Reverse(months)
	list = append(list, months[:2]...)
	days := []string{}
	for d := firstDay(today); !d.After(today); d = d.AddDate(0, 0, 1) {
		days = append(days, d.Format(dayForm))
	}
	slices.Reverse(days)
	list = append(list, days...)
	return append(list, months[2:]...)
}

// stale: bills change until three days after a day, and until the third
// of the next month.
func stale(period string, read int64, now time.Time, zone *time.Location) bool {
	if len(period) > 7 {
		d, _ := time.ParseInLocation(dayForm, period, zone)
		return read < d.AddDate(0, 0, 4).UnixMilli()
	}
	m, _ := time.ParseInLocation(monthForm, period, zone)
	return read < m.AddDate(0, 1, 3).UnixMilli()
}

func (r *Result) prune(today time.Time) {
	from, day := firstMonth(today).Format(monthForm), firstDay(today).Format(dayForm)
	for k := range r.Months {
		if k < from {
			delete(r.Months, k)
		}
	}
	for k := range r.Days {
		if k < day {
			delete(r.Days, k)
		}
	}
}

// problem notes that a source failed; what it gave before stays.
func (r *Result) problem(source, label string, err error, now time.Time) {
	r.Problems = slices.DeleteFunc(r.Problems, func(p Problem) bool { return p.Source == source })
	r.Problems = append(r.Problems, Problem{source, label, explain(source, err), r.Read[source]})
}

func (r *Result) solved(source string, now time.Time) {
	r.Problems = slices.DeleteFunc(r.Problems, func(p Problem) bool { return p.Source == source })
	r.Read[source] = now.UnixMilli()
}

// take replaces the servers of the sources that answered.
func (r *Result) take(parts []part, now time.Time) {
	list := []Server{}
	asked := map[string]bool{}
	for _, p := range parts {
		asked[p.source] = true
		list = append(list, p.servers...)
		if p.err == nil {
			r.solved(p.source, now)
			continue
		}
		r.problem(p.source, p.label, p.err, now)
		for _, old := range r.Servers {
			// A product that could not list its regions covers all of them.
			if (old.Source == p.source || strings.HasPrefix(old.Source, p.source+":")) && !slices.ContainsFunc(list, func(s Server) bool { return s.ID == old.ID }) {
				list = append(list, old)
				asked[old.Source] = true
			}
		}
	}
	r.Servers = list
	r.Problems = slices.DeleteFunc(r.Problems, func(p Problem) bool {
		return p.Source != "key" && p.Source != "balance" && p.Source != "bills" && !asked[p.Source]
	})
}

func isBadKey(err error) bool {
	var a *aliyunError
	var g *googleError
	return errors.As(err, &a) && a.badKey() || errors.As(err, &g) && g.badKey()
}

// needs names the read-only permission of a source.
func needs(source string) string {
	switch {
	case strings.HasPrefix(source, "ecs"):
		return "AliyunECSReadOnlyAccess"
	case strings.HasPrefix(source, "swas"):
		return "swas-open:ListInstances（没有现成的只读策略，请用添加账号时给出的自定义策略）"
	case strings.HasPrefix(source, "gce"):
		return "Compute Viewer"
	case source == "load/google":
		return "Monitoring Viewer"
	case source == "load/ecs":
		return "ecs:DescribeInstanceMonitorData"
	case source == "load/cms":
		return "cms:QueryMetricList"
	case source == "load/swas":
		return "swas-open:DescribeMonitorData"
	case source == "bills/google":
		return "BigQuery Job User 和 BigQuery Data Viewer"
	}
	return "AliyunBSSReadOnlyAccess"
}

// explain turns an error into something to show.
func explain(source string, err error) string {
	var a *aliyunError
	var g *googleError
	var dns *net.DNSError
	var timeout net.Error
	var op *net.OpError
	switch {
	case errors.As(err, &a) && a.denied():
		return "没有权限，请给这个 RAM 用户授予 " + needs(source)
	case errors.As(err, &g) && g.denied():
		if source == "bills" {
			source = "bills/google"
		}
		return "没有权限，请给这个服务账号授予 " + needs(source)
	case source == "load/google" && errors.As(err, &g) && g.disabled():
		return "这个项目没有启用 Cloud Monitoring API，请在谷歌云控制台的「API 和服务」里启用"
	case errors.As(err, &a), errors.As(err, &g):
		return err.Error()
	case errors.As(err, &dns):
		return "找不到服务器 " + dns.Name + "，请检查网络"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return "连接超时，请检查网络或代理"
	case errors.As(err, &op):
		return "连不上云服务，请检查网络或代理"
	}
	return clip(err.Error(), 240)
}
