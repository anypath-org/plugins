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
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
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
	Agent    bool // the monitoring agent runs on the Google server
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
				"ExpiredTime": c.Today.AddDate(0, 5, 0).UTC().Format(time.RFC3339), "ResourceSpec": m{"Cpu": 2, "Memory": 0.5, "DiskSize": 20}, "Image": m{"ImageName": "Debian"}})
		}
		reply(200, m{"Instances": list, "TotalCount": len(list)})
	case "DescribeInstanceMonitorData":
		list := []m{}
		from, to, step := span(q.Get("StartTime"), q.Get("EndTime"), q.Get("Period"))
		if to.Sub(from)/step > 400 {
			reply(400, m{"Code": "InvalidParameter.TooManyDataQueried", "Message": "Too many data queried."})
			return
		}
		for t := from; q.Get("InstanceId") == "i-web1" && t.Before(to); t = t.Add(step) {
			seconds := int(step / time.Second)
			list = append(list, m{"InstanceId": "i-web1", "TimeStamp": t.UTC().Format(time.RFC3339), "CPU": 20 + wave(t, 15), "InternetRX": 8 * seconds, "InternetTX": 80 * seconds, "IntranetRX": 1, "IntranetTX": 1, "BPSRead": 4096, "BPSWrite": 20480, "IOPSRead": 12, "IOPSWrite": 34})
		}
		reply(200, m{"MonitorData": m{"InstanceMonitorData": list}})
	case "DescribeMetricList", "DescribeMonitorData":
		name := q.Get("MetricName")
		from, to, step := span(q.Get("StartTime"), q.Get("EndTime"), q.Get("Period"))
		points := []m{}
		values := map[string]float64{"memory_usedutilization": 61.5, "CPU_UTILIZATION": 7.5, "MEMORY_ACTUALUSEDSPACE": 128 << 20, "DISKUSAGE_USED": 5 << 30, "VPC_PUBLICIP_INTERNETIN_RATE": 8000, "VPC_PUBLICIP_INTERNETOUT_RATE": 16000, "DISK_READ_IOPS": 3, "DISK_WRITE_IOPS": 4,
			"load_1m": 1.25, "load_5m": .9, "load_15m": .7, "cpu_user": 14, "cpu_system": 6, "cpu_wait": 3, "cpu_other": .5, "memory_actualusedspace": 2 << 30, "memory_usedspace": 3 << 30, "memory_freespace": 1 << 30}
		for t := from; t.Before(to); t = t.Add(step) {
			at := t.UnixMilli()
			switch {
			case action == "DescribeMetricList" && q.Get("Dimensions") != `[{"instanceId":"i-web1"}]`:
			case name == "diskusage_utilization":
				points = append(points, m{"timestamp": at, "instanceId": "i-web1", "device": "/dev/vda1", "Average": 41.2}, m{"timestamp": at, "instanceId": "i-web1", "device": "/dev/vdb1", "Average": 92.5})
			case name == "diskusage_used":
				points = append(points, m{"timestamp": at, "device": "/dev/vda1", "Average": 16.5 * (1 << 30)}, m{"timestamp": at, "device": "/dev/vdb1", "Average": 1.85 * (1 << 40)})
			case name == "diskusage_total":
				points = append(points, m{"timestamp": at, "device": "/dev/vda1", "Average": 40 << 30}, m{"timestamp": at, "device": "/dev/vdb1", "Average": 2 << 40})
			case name == "networkin_packages", name == "networkout_packages":
				points = append(points, m{"timestamp": at, "device": "eth0", "Average": 800}, m{"timestamp": at, "device": "docker0", "Average": 500}, m{"timestamp": at, "device": "lo", "Average": 100})
			case name == "net_tcpconnection":
				points = append(points, m{"timestamp": at, "state": "TCP_TOTAL", "Average": 50}, m{"timestamp": at, "state": "ESTABLISHED", "Average": 35}, m{"timestamp": at, "state": "NON_ESTABLISHED", "Average": 15}, m{"timestamp": at, "state": "LISTEN", "Average": 9})
			default:
				if _, known := values[name]; !known {
					reply(400, m{"Code": "InvalidParameter", "Message": "unknown metric " + name})
					return
				}
				points = append(points, m{"timestamp": at, "Average": values[name]})
			}
		}
		b, _ := json.Marshal(points)
		reply(200, m{"Code": "200", "Success": true, "Datapoints": string(b), "Period": q.Get("Period")})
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

func span(from, to, period string) (time.Time, time.Time, time.Duration) {
	read := func(s string) time.Time {
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return time.UnixMilli(n)
		}
		t, _ := time.Parse(time.RFC3339, s)
		return t
	}
	n, _ := strconv.Atoi(strings.TrimSuffix(period, "s"))
	return read(from), read(to), time.Duration(max(n, 1)) * time.Second
}

func wave(t time.Time, height float64) int {
	return int(height * (1 + math.Sin(float64(t.Unix())/900)) / 2)
}

// series answers for one metric of a Google server, the newest point first.
func (c *Cloud) series(q url.Values, reply func(int, any)) {
	filter := q.Get("filter")
	has := func(s string) bool { return strings.Contains(filter, s) }
	agent := has("agent.googleapis.com")
	if agent && !c.Agent {
		reply(404, m{"error": m{"code": 404, "message": "Cannot find metric(s) that match type", "status": "NOT_FOUND"}})
		return
	}
	from, to, step := span(q.Get("interval.startTime"), q.Get("interval.endTime"), q.Get("aggregation.alignmentPeriod"))
	list := []m{}
	add := func(labels m, value func(time.Time) float64) {
		points := []m{}
		for t := to; t.After(from); t = t.Add(-step) {
			points = append(points, m{"interval": m{"startTime": t.Add(-step).UTC().Format(time.RFC3339), "endTime": t.UTC().Format(time.RFC3339)}, "value": m{"doubleValue": value(t)}})
		}
		list = append(list, m{"metric": m{"labels": labels}, "points": points})
	}
	flat := func(v float64) func(time.Time) float64 { return func(time.Time) float64 { return v } }
	switch {
	case !has(`resource.labels.instance_id = "111"`):
	case has("agent.googleapis.com/cpu/utilization"):
		for state, v := range map[string]float64{"idle": 70, "user": 18, "nice": 1, "system": 6, "wait": 4, "softirq": .5, "steal": .5} {
			add(m{"cpu_state": state}, flat(v))
		}
	case has("cpu/load_"):
		for name, v := range map[string]float64{"load_1m": 2.5, "load_5m": 1.75, "load_15m": 1.2} {
			if has(name) {
				add(m{}, flat(v))
			}
		}
	case has("count_by_state"):
		add(m{"state": "running"}, flat(3))
		add(m{"state": "sleeping"}, flat(120))
	case has("memory/bytes_used"):
		for state, v := range map[string]float64{"used": 768, "free": 256, "cached": 800, "buffered": 100, "slab": 124} {
			add(m{"state": state}, flat(v*(1<<20)))
		}
	case has("swap/percent_used"):
		add(m{}, flat(12.5))
	case has("disk/io_time"):
		add(m{}, flat(430))
	case has("tcp_connections"):
		for state, v := range map[string]float64{"ESTABLISHED": 42, "LISTEN": 11, "TIME_WAIT": 7} {
			add(m{"tcp_state": state}, flat(v))
		}
	case has("cpu/utilization"):
		add(m{}, func(t time.Time) float64 { return .2 + float64(wave(t, 50))/100 })
	case has("ram_used"):
		add(m{}, flat(1<<30))
	case has("memory/percent_used"):
		add(m{"state": "used"}, flat(37.5))
	case has("disk/percent_used"):
		add(m{"device": "/dev/sda1"}, flat(55))
		add(m{"device": "/dev/loop0"}, flat(100))
	case has("disk/bytes_used"):
		size := 40.0
		if has(`"used"`) {
			size = 55
		} else if has(`"reserved"`) {
			size = 5
		}
		add(m{"device": "/dev/sda1"}, flat(size*(1<<30)))
	case has("received_bytes_count"), has("write_bytes_count"):
		add(m{}, func(t time.Time) float64 { return float64(100000 + 20000*wave(t, 40)) })
	default:
		add(m{}, func(t time.Time) float64 { return float64(50000 + 9000*wave(t.Add(time.Hour), 40)) })
	}
	reply(200, m{"timeSeries": list})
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
	case "monitoring.googleapis.com/v3/projects/" + Project + "/timeSeries":
		c.series(r.URL.Query(), reply)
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
