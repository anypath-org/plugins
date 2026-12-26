package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Only these operations are called, all of them queries:
// ECS DescribeRegions, DescribeInstances; SWAS ListRegions, ListInstances;
// BSS QueryAccountBalance, QueryAccountBill; and for the load of a server
// ECS DescribeInstanceMonitorData, SWAS DescribeMonitorData and CMS
// DescribeMetricList.
type aliyun struct {
	http       *http.Client
	id, secret string
	intl       bool

	mu   sync.Mutex
	next time.Time // of the billing service, which allows 10 calls a second
}

// aliyunError is a refusal of the service.
type aliyunError struct{ Code, Message string }

func (e *aliyunError) Error() string {
	c := e.Code
	switch {
	case strings.HasPrefix(c, "InvalidAccessKeyId.Inactive"):
		return "这个 AccessKey 已被停用"
	case strings.HasPrefix(c, "InvalidAccessKeyId"):
		return "找不到这个 AccessKey ID，请检查是否填错或已删除"
	case strings.HasPrefix(c, "SignatureDoesNotMatch"), strings.HasPrefix(c, "IncompleteSignature"):
		return "AccessKey Secret 不正确"
	case strings.HasPrefix(c, "InvalidTimeStamp"), strings.HasPrefix(c, "IllegalTimestamp"):
		return "本机时间不准，阿里云拒绝了请求，请校准系统时间"
	case strings.HasPrefix(c, "Throttling"):
		return "阿里云限制了访问频率，稍后会自动重试"
	}
	return "阿里云拒绝了请求：" + clip(c+" "+e.Message, 200)
}

func (e *aliyunError) denied() bool {
	c := strings.ToLower(e.Code)
	return c == "403" || strings.HasPrefix(c, "forbidden") || strings.HasPrefix(c, "nopermission") || strings.HasPrefix(c, "notauthorized") || strings.HasPrefix(c, "accessdenied")
}

// badKey: no request with this key will succeed.
func (e *aliyunError) badKey() bool {
	for _, p := range []string{"InvalidAccessKeyId", "SignatureDoesNotMatch", "IncompleteSignature"} {
		if strings.HasPrefix(e.Code, p) {
			return true
		}
	}
	return false
}

func hash(b string) string {
	s := sha256.Sum256([]byte(b))
	return hex.EncodeToString(s[:])
}

func encode(s string) string { return strings.ReplaceAll(url.QueryEscape(s), "+", "%20") }

// sign adds the headers of signature version 3 (ACS3-HMAC-SHA256) to a
// request without a body.
func sign(r *http.Request, id, secret, action, version, nonce string, now time.Time) {
	r.Header.Set("x-acs-action", action)
	r.Header.Set("x-acs-version", version)
	r.Header.Set("x-acs-date", now.UTC().Format("2006-01-02T15:04:05Z"))
	r.Header.Set("x-acs-signature-nonce", nonce)
	r.Header.Set("x-acs-content-sha256", hash(""))
	names, lines := []string{"host"}, map[string]string{"host": r.URL.Host}
	for k := range r.Header {
		if l := strings.ToLower(k); strings.HasPrefix(l, "x-acs-") {
			names = append(names, l)
			lines[l] = strings.TrimSpace(r.Header.Get(k))
		}
	}
	slices.Sort(names)
	var headers strings.Builder
	for _, n := range names {
		headers.WriteString(n + ":" + lines[n] + "\n")
	}
	signed := strings.Join(names, ";")
	request := strings.Join([]string{r.Method, "/", r.URL.RawQuery, headers.String(), signed, hash("")}, "\n")
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("ACS3-HMAC-SHA256\n" + hash(request)))
	r.Header.Set("Authorization", "ACS3-HMAC-SHA256 Credential="+id+",SignedHeaders="+signed+",Signature="+hex.EncodeToString(mac.Sum(nil)))
}

func query(params map[string]string) string {
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for i, k := range keys {
		keys[i] = encode(k) + "=" + encode(params[k])
	}
	return strings.Join(keys, "&")
}

const answerLimit = 32 << 20

// call asks until the service answers; busy and broken ones are asked again.
func (a *aliyun) call(ctx context.Context, host, version, action string, params map[string]string, out any) error {
	var err error
	for try := range 4 {
		if try > 0 {
			if e := sleep(ctx, time.Duration(try*try)*retryAfter); e != nil {
				return err
			}
		}
		var again bool
		if again, err = a.once(ctx, host, version, action, params, out); !again {
			return err
		}
	}
	return err
}

var retryAfter = time.Second

func sleep(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

func (a *aliyun) once(ctx context.Context, host, version, action string, params map[string]string, out any) (again bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, "POST", "https://"+host+"/", nil)
	if err != nil {
		return false, err
	}
	r.URL.RawQuery = query(params)
	r.Header.Set("Accept", "application/json")
	nonce := make([]byte, 16)
	rand.Read(nonce)
	sign(r, a.id, a.secret, action, version, hex.EncodeToString(nonce), time.Now())
	res, err := a.http.Do(r)
	if err != nil {
		return false, err // a region may be out of reach; do not wait again
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, answerLimit))
	if err != nil {
		return true, err
	}
	// The billing service also reports refusals with status 200.
	var head struct {
		Code, Message string
		Success       *bool
	}
	json.Unmarshal(b, &head)
	if res.StatusCode != 200 || (head.Success != nil && !*head.Success) {
		if head.Code == "" {
			return res.StatusCode >= 500, fmt.Errorf("阿里云没有正常响应（%d）", res.StatusCode)
		}
		e := &aliyunError{head.Code, head.Message}
		return res.StatusCode >= 500 || strings.HasPrefix(e.Code, "Throttling"), e
	}
	if err := json.Unmarshal(b, out); err != nil {
		return false, errors.New("看不懂阿里云的回答")
	}
	return false, nil
}

const (
	ecsVersion  = "2014-05-26"
	swasVersion = "2020-06-01"
	bssVersion  = "2017-12-14"
)

type region struct{ RegionId, LocalName, RegionEndpoint string }

// host is the region's endpoint, if it is one of Aliyun's.
func (r region) host(product string) string {
	if h := r.RegionEndpoint; strings.HasSuffix(h, ".aliyuncs.com") && !strings.ContainsAny(h, "/:@?#") {
		return h
	}
	return product + "." + r.RegionId + ".aliyuncs.com"
}

// check verifies the key: every valid key may list the regions.
func (a *aliyun) check(ctx context.Context) error {
	_, err := a.regions(ctx, "ecs")
	return err
}

func (a *aliyun) regions(ctx context.Context, product string) ([]region, error) {
	lang := map[string]string{"AcceptLanguage": "zh-CN"}
	if product == "ecs" {
		var v struct{ Regions struct{ Region []region } }
		err := a.call(ctx, "ecs.aliyuncs.com", ecsVersion, "DescribeRegions", lang, &v)
		return v.Regions.Region, err
	}
	host := "swas.cn-hangzhou.aliyuncs.com"
	if a.intl {
		host = "swas.ap-southeast-1.aliyuncs.com"
	}
	var v struct{ Regions []region }
	err := a.call(ctx, host, swasVersion, "ListRegions", lang, &v)
	return v.Regions, err
}

// part is what one source of servers gave: a region of a product.
type part struct {
	source, label string
	servers       []Server
	err           error
}

// servers asks every region. A source that failed is reported as such.
func (a *aliyun) servers(ctx context.Context) []part {
	var parts []part
	var mu sync.Mutex
	var wg sync.WaitGroup
	busy := make(chan struct{}, 8)
	for _, p := range []struct {
		product, label string
		list           func(context.Context, region) ([]Server, error)
	}{{"ecs", "云服务器 ECS", a.ecs}, {"swas", "轻量应用服务器", a.swas}} {
		wg.Go(func() {
			regions, err := a.regions(ctx, p.product)
			if err != nil {
				mu.Lock()
				defer mu.Unlock()
				parts = append(parts, part{source: p.product, label: p.label, err: err})
				return
			}
			for _, r := range regions {
				wg.Go(func() {
					busy <- struct{}{}
					defer func() { <-busy }()
					list, err := p.list(ctx, r)
					for i := range list {
						list[i].Source, list[i].Region, list[i].RegionName = p.product+":"+r.RegionId, r.RegionId, r.LocalName
					}
					mu.Lock()
					defer mu.Unlock()
					parts = append(parts, part{p.product + ":" + r.RegionId, p.label + " " + r.LocalName, list, err})
				})
			}
		})
	}
	wg.Wait()
	slices.SortFunc(parts, func(a, b part) int { return strings.Compare(a.source, b.source) })
	return parts
}

func aliyunStatus(s string) string {
	switch s {
	case "Running":
		return "running"
	case "Stopped", "Disabled":
		return "stopped"
	}
	return "changing"
}

// moment reads the two forms of time, to the minute or the second.
func moment(s string) int64 {
	for _, f := range []string{time.RFC3339, "2006-01-02T15:04Z"} {
		if t, err := time.Parse(f, s); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

func some(list ...string) []string {
	out := []string{}
	for _, s := range list {
		if s != "" && !slices.Contains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

func (a *aliyun) ecs(ctx context.Context, r region) ([]Server, error) {
	list := []Server{}
	params := map[string]string{"RegionId": r.RegionId, "MaxResults": "100"}
	for {
		var v struct {
			NextToken string
			Instances struct {
				Instance []struct {
					InstanceId, InstanceName, Status, ZoneId, InstanceType, OSName string
					ExpiredTime, InstanceChargeType                                string
					Cpu, Memory                                                    int
					PublicIpAddress                                                struct{ IpAddress []string }
					InnerIpAddress                                                 struct{ IpAddress []string }
					EipAddress                                                     struct{ IpAddress string }
					VpcAttributes                                                  struct{ PrivateIpAddress struct{ IpAddress []string } }
				}
			}
		}
		if err := a.call(ctx, r.host("ecs"), ecsVersion, "DescribeInstances", params, &v); err != nil {
			return nil, err
		}
		for _, i := range v.Instances.Instance {
			s := Server{ID: i.InstanceId, Name: i.InstanceName, Kind: "ecs", Status: aliyunStatus(i.Status), Zone: i.ZoneId, Type: i.InstanceType,
				CPU: float64(i.Cpu), Memory: i.Memory, OS: i.OSName,
				Public:  some(append([]string{i.EipAddress.IpAddress}, i.PublicIpAddress.IpAddress...)...),
				Private: some(append(i.VpcAttributes.PrivateIpAddress.IpAddress, i.InnerIpAddress.IpAddress...)...)}
			// Servers paid by use carry a date far in the future.
			if i.InstanceChargeType == "PrePaid" {
				s.Expires = moment(i.ExpiredTime)
			}
			list = append(list, s)
		}
		if v.NextToken == "" || v.NextToken == params["NextToken"] {
			return list, nil
		}
		params["NextToken"] = v.NextToken
	}
}

func (a *aliyun) swas(ctx context.Context, r region) ([]Server, error) {
	list := []Server{}
	for page := 1; ; page++ {
		var v struct {
			TotalCount int
			Instances  []struct {
				InstanceId, InstanceName, Status, ExpiredTime string
				PublicIpAddress, InnerIpAddress               string
				ResourceSpec                                  struct{ Cpu, Memory, DiskSize float64 }
				Image                                         struct{ ImageName string }
			}
		}
		err := a.call(ctx, r.host("swas"), swasVersion, "ListInstances", map[string]string{"RegionId": r.RegionId, "PageNumber": strconv.Itoa(page), "PageSize": "100"}, &v)
		if err != nil {
			return nil, err
		}
		for _, i := range v.Instances {
			list = append(list, Server{ID: i.InstanceId, Name: i.InstanceName, Kind: "swas", Status: aliyunStatus(i.Status), CPU: i.ResourceSpec.Cpu,
				Memory: int(i.ResourceSpec.Memory * 1024), Disk: i.ResourceSpec.DiskSize, OS: i.Image.ImageName, Public: some(i.PublicIpAddress), Private: some(i.InnerIpAddress), Expires: moment(i.ExpiredTime)})
		}
		if len(v.Instances) == 0 || page*100 >= v.TotalCount {
			return list, nil
		}
	}
}

// bss calls the billing service, at most about seven times a second.
func (a *aliyun) bss(ctx context.Context, action string, params map[string]string, out any) error {
	a.mu.Lock()
	now := time.Now()
	at := a.next
	if at.Before(now) {
		at = now
	}
	a.next = at.Add(billingGap)
	a.mu.Unlock()
	if err := sleep(ctx, at.Sub(now)); err != nil {
		return err
	}
	host := "business.aliyuncs.com"
	if a.intl {
		host = "business.ap-southeast-1.aliyuncs.com"
	}
	return a.call(ctx, host, bssVersion, action, params, out)
}

var billingGap = 150 * time.Millisecond

func (a *aliyun) balance(ctx context.Context) (*Balance, error) {
	var v struct {
		Data struct{ AvailableAmount, Currency string }
	}
	if err := a.bss(ctx, "QueryAccountBalance", nil, &v); err != nil {
		return nil, err
	}
	m, ok := parseMoney(v.Data.AvailableAmount)
	if !ok || v.Data.Currency == "" {
		return nil, errors.New("看不懂阿里云返回的余额")
	}
	return &Balance{Amount: m, Currency: v.Data.Currency}, nil
}

// bill is the amount payable per product of a month (2026-01) or a day.
func (a *aliyun) bill(ctx context.Context, period string) (Costs, error) {
	params := map[string]string{"BillingCycle": period[:7], "IsGroupByProduct": "true", "PageSize": "300", "Granularity": "MONTHLY"}
	if len(period) > 7 {
		params["Granularity"], params["BillingDate"] = "DAILY", period
	}
	costs := Costs{}
	for page := 1; ; page++ {
		params["PageNum"] = strconv.Itoa(page)
		var v struct {
			Data struct {
				TotalCount int
				Items      struct {
					Item []struct {
						ProductName, ProductCode, Currency string
						PretaxAmount                       decimal
					}
				}
			}
		}
		if err := a.bss(ctx, "QueryAccountBill", params, &v); err != nil {
			return nil, err
		}
		for _, i := range v.Data.Items.Item {
			m, ok := parseMoney(string(i.PretaxAmount))
			if !ok {
				return nil, errors.New("看不懂阿里云账单里的金额")
			}
			name := i.ProductName
			if name == "" {
				name = i.ProductCode
			}
			if m != 0 {
				costs.add(i.Currency, name, m)
			}
		}
		if len(v.Data.Items.Item) == 0 || page*300 >= v.Data.TotalCount {
			return costs, nil
		}
	}
}
