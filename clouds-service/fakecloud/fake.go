// Package fakecloud answers like Aliyun and Google Cloud, for the tests of
// clouds-service and of the view. It listens for all their host names.
package fakecloud

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	KeyID     = "LTAIfakefakefake"
	KeySecret = "fake-secret"
	Email     = "viewer@demo-project.iam.gserviceaccount.com"
	Project   = "demo-project"
	Table     = "demo-project.billing.gcp_billing_export_v1_0123AB_4567CD_89EF01"
)

type Cloud struct {
	*httptest.Server
	mu       sync.Mutex
	Calls    []string          // "host action period"
	Fail     map[string]string // "host action", or "action", to an error code
	Balance  string
	Expires  time.Time
	Today    time.Time
	Spike    string // a day (2026-01-02) that costs ten times as much
	NoExport bool
	Gone     bool // the server web-1 was released
	Query    map[string]any
	Pages    bool // answers in several pages
	key      *rsa.PrivateKey
}

func New(today time.Time) *Cloud {
	k, _ := rsa.GenerateKey(rand.Reader, 2048)
	c := &Cloud{Fail: map[string]string{}, Balance: "1,234.50", Today: today, Expires: today.Add(5*24*time.Hour + time.Minute), key: k}
	c.Server = httptest.NewTLSServer(c)
	return c
}

// Transport reaches the fake under any host name.
func Transport(address string) *http.Transport {
	return &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}}
}

func (c *Cloud) Address() string { return c.Listener.Addr().String() }

// GoogleKey is a key file whose address leads elsewhere.
func (c *Cloud) GoogleKey() string {
	der, _ := x509.MarshalPKCS8PrivateKey(c.key)
	b, _ := json.Marshal(map[string]string{"type": "service_account", "project_id": Project, "private_key_id": "k1", "client_email": Email,
		"private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})), "token_uri": "https://evil.example/token"})
	return string(b)
}

// Set changes the fake while it runs.
func (c *Cloud) Set(f func(c *Cloud)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f(c)
}

func (c *Cloud) Seen(pattern string) (n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, s := range c.Calls {
		if regexp.MustCompile(pattern).MatchString(s) {
			n++
		}
	}
	return
}

type m = map[string]any

func (c *Cloud) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	reply := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	if strings.HasSuffix(r.Host, ".aliyuncs.com") {
		c.aliyun(r, reply)
	} else if strings.HasSuffix(r.Host, ".googleapis.com") {
		c.google(r, reply)
	} else {
		c.Calls = append(c.Calls, r.Host+" "+r.URL.Path)
		reply(404, m{})
	}
}

func (c *Cloud) aliyun(r *http.Request, reply func(int, any)) {
	q := r.URL.Query()
	action := r.Header.Get("x-acs-action")
	period := q.Get("BillingDate")
	if period == "" {
		period = q.Get("BillingCycle")
	}
	c.Calls = append(c.Calls, r.Host+" "+action+" "+period)
	auth := r.Header.Get("Authorization")
	if !strings.Contains(auth, "Credential="+KeyID+",") {
		reply(404, m{"Code": "InvalidAccessKeyId.NotFound", "Message": "Specified access key is not found."})
		return
	}
	for _, k := range []string{action, r.Host + " " + action} {
		if code := c.Fail[k]; code != "" {
			reply(403, m{"Code": code, "Message": "refused"})
			return
		}
	}
	regions := func(product string) []m {
		l := []m{}
		for id, name := range map[string]string{"cn-hangzhou": "华东1（杭州）", "cn-hongkong": "中国香港"} {
			l = append(l, m{"RegionId": id, "LocalName": name, "RegionEndpoint": product + "." + id + ".aliyuncs.com"})
		}
		return l
	}
	hangzhou := q.Get("RegionId") == "cn-hangzhou"
	switch action {
	case "DescribeRegions":
		reply(200, m{"Regions": m{"Region": regions("ecs")}})
	case "ListRegions":
		reply(200, m{"Regions": regions("swas")})
	case "DescribeInstances":
		list := []m{}
		add := func(id, name, status, charge, expires, public string) {
			list = append(list, m{"InstanceId": id, "InstanceName": name, "Status": status, "ZoneId": q.Get("RegionId") + "-h", "InstanceType": "ecs.e-c1m2.large", "Cpu": 2, "Memory": 4096,
				"OSName": "Ubuntu 24.04 64位", "InstanceChargeType": charge, "ExpiredTime": expires, "PublicIpAddress": m{"IpAddress": []string{}}, "EipAddress": m{"IpAddress": public},
				"InnerIpAddress": m{"IpAddress": []string{}}, "VpcAttributes": m{"PrivateIpAddress": m{"IpAddress": []string{"172.16.0.8"}}}})
		}
		next := ""
		if hangzhou && q.Get("NextToken") == "" {
			if !c.Gone {
				add("i-web1", "web-1", "Running", "PrePaid", c.Expires.UTC().Format("2006-01-02T15:04Z"), "47.96.0.10")
			}
			if c.Pages {
				next = "page2"
			}
		}
		if hangzhou && (q.Get("NextToken") == "page2" || !c.Pages) {
			add("i-job", "定时任务", "Stopped", "PostPaid", "2099-12-31T15:59Z", "")
		}
		reply(200, m{"Instances": m{"Instance": list}, "NextToken": next})
	case "ListInstances":
		list := []m{}
		if !hangzhou {
			list = append(list, m{"InstanceId": "swas-1", "InstanceName": "香港跳板", "Status": "Running", "PublicIpAddress": "8.210.0.20", "InnerIpAddress": "172.19.0.3",
				"ExpiredTime": c.Today.AddDate(0, 5, 0).UTC().Format(time.RFC3339), "ResourceSpec": m{"Cpu": 2, "Memory": 0.5}, "Image": m{"ImageName": "Debian"}})
		}
		reply(200, m{"Instances": list, "TotalCount": len(list)})
	case "QueryAccountBalance":
		reply(200, m{"Code": "Success", "Success": true, "Data": m{"AvailableAmount": c.Balance, "Currency": "CNY"}})
	case "QueryAccountBill":
		items := []m{}
		if period <= c.Today.Format("2006-01-02") {
			web, disk := 6.1, 1.23
			if len(period) == 7 {
				web, disk = 180, 40.05
			}
			if period == c.Spike {
				web *= 10
			}
			items = []m{{"ProductName": "云服务器 ECS", "ProductCode": "ecs", "PretaxAmount": web, "Currency": "CNY"}, {"ProductName": "对象存储 OSS", "ProductCode": "oss", "PretaxAmount": disk, "Currency": "CNY"}, {"ProductName": "免费", "PretaxAmount": 0, "Currency": "CNY"}}
		}
		reply(200, m{"Code": "Success", "Success": true, "Data": m{"TotalCount": len(items), "Items": m{"Item": items}}})
	default:
		reply(400, m{"Code": "InvalidAction.NotFound", "Message": action})
	}
}

func (c *Cloud) google(r *http.Request, reply func(int, any)) {
	path := r.Host + r.URL.Path
	c.Calls = append(c.Calls, r.Method+" "+path)
	for k, code := range c.Fail {
		if strings.Contains(path, k) {
			reply(403, m{"error": m{"code": 403, "message": "refused", "errors": []m{{"reason": code}}}})
			return
		}
	}
	if path == "oauth2.googleapis.com/token" {
		r.ParseForm()
		parts := strings.Split(r.Form.Get("assertion"), ".")
		if len(parts) != 3 {
			reply(400, m{"error": "invalid_grant", "error_description": "Invalid JWT"})
			return
		}
		reply(200, m{"access_token": "token", "expires_in": 3600})
		return
	}
	if r.Header.Get("Authorization") != "Bearer token" {
		reply(401, m{"error": m{"code": 401, "message": "no token"}})
		return
	}
	compute, bigquery := "compute.googleapis.com/compute/v1/projects/"+Project, "bigquery.googleapis.com/bigquery/v2/projects/"+Project
	switch path {
	case compute + "/aggregated/instances":
		zone := "https://www.googleapis.com/compute/v1/projects/demo-project/zones/asia-east2-a"
		one := func(id, name, status, kind string) m {
			return m{"id": id, "name": name, "status": status, "zone": zone, "machineType": zone + "/machineTypes/" + kind, "disks": []m{{"boot": true, "licenses": []string{"https://www.googleapis.com/compute/v1/projects/debian-cloud/global/licenses/debian-12-bookworm"}}},
				"networkInterfaces": []m{{"networkIP": "10.170.0.2", "accessConfigs": []m{{"natIP": "34.92.0.30"}}}}}
		}
		reply(200, m{"items": m{"zones/asia-east2-a": m{"instances": []m{one("111", "gce-main", "RUNNING", "e2-small"), one("222", "gce-old", "TERMINATED", "n2-custom-4-5120")}}, "zones/us-west1-a": m{"warning": m{"code": "NO_RESULTS_ON_PAGE"}}}})
	case compute + "/zones/asia-east2-a/machineTypes/e2-small":
		reply(200, m{"guestCpus": 2, "memoryMb": 2048})
	case bigquery + "/datasets":
		sets := []m{}
		if !c.NoExport {
			sets = append(sets, m{"datasetReference": m{"datasetId": "billing"}})
		}
		reply(200, m{"datasets": sets})
	case bigquery + "/datasets/billing/tables":
		reply(200, m{"tables": []m{{"tableReference": m{"tableId": strings.Split(Table, ".")[2]}}, {"tableReference": m{"tableId": "other"}}}})
	case bigquery + "/queries":
		b, _ := io.ReadAll(r.Body)
		c.Query = nil
		json.Unmarshal(b, &c.Query)
		reply(200, m{"jobComplete": false, "jobReference": m{"jobId": "job1", "location": "US"}})
	case bigquery + "/queries/job1":
		rows := []m{}
		cell := func(v ...string) m {
			f := []m{}
			for _, s := range v {
				f = append(f, m{"v": s})
			}
			return m{"f": f}
		}
		for i := range 45 {
			d := c.Today.AddDate(0, 0, -i)
			rows = append(rows, cell(d.Format("200601"), d.Format("2006-01-02"), "USD", "Compute Engine", "0.4350001"), cell(d.Format("200601"), d.Format("2006-01-02"), "USD", "Networking", "-0.01"))
		}
		reply(200, m{"jobComplete": true, "jobReference": m{"jobId": "job1", "location": "US"}, "rows": rows, "totalRows": fmt.Sprint(len(rows))})
	default:
		reply(404, m{"error": m{"code": 404, "message": path}})
	}
}
