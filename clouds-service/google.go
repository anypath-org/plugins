package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // Windows has none
)

// Only these operations are called, all of them queries, with scopes that
// allow no others: Compute instances.aggregatedList and machineTypes.get;
// BigQuery datasets.list, tables.list, jobs.query and jobs.getQueryResults;
// Monitoring timeSeries.list.
const googleScopes = "https://www.googleapis.com/auth/compute.readonly https://www.googleapis.com/auth/cloud-platform.read-only https://www.googleapis.com/auth/monitoring.read"

// The addresses are fixed. Those in a key file are never used.
const (
	googleToken   = "https://oauth2.googleapis.com/token"
	googleCompute = "https://compute.googleapis.com/compute/v1/projects/"
	googleQuery   = "https://bigquery.googleapis.com/bigquery/v2/projects/"
)

// A query that would read more fails without a charge. The first TiB a
// month is free; four automatic queries a day stay far below it.
const scanLimit = 2 << 30

// googleKey is the secret of a service account.
type googleKey struct {
	Type         string `json:"type"`
	Project      string `json:"project_id"`
	PrivateKeyID string `json:"private_key_id"`
	PrivateKey   string `json:"private_key"`
	Email        string `json:"client_email"`
}

var (
	projectPattern = regexp.MustCompile(`^([a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$`)
	tablePattern   = regexp.MustCompile(`^((?:[a-z0-9.-]+:)?[a-z0-9-]+)\.([A-Za-z0-9_]+)\.(gcp_billing_export_v1_[A-Za-z0-9_-]+)$`)
)

func parseGoogleKey(text string) (googleKey, error) {
	var k googleKey
	if json.Unmarshal([]byte(text), &k) != nil {
		return k, errors.New("这不是服务账号的 JSON 密钥文件")
	}
	if k.Type != "service_account" || k.Email == "" || !projectPattern.MatchString(k.Project) {
		return k, errors.New("请使用谷歌云「服务账号」的 JSON 密钥，不是 OAuth 客户端或 API 密钥")
	}
	_, err := k.signer()
	return k, err
}

func (k googleKey) signer() (*rsa.PrivateKey, error) {
	bad := errors.New("密钥文件里的私钥无效")
	block, _ := pem.Decode([]byte(k.PrivateKey))
	if block == nil {
		return nil, bad
	}
	p, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, isRSA := p.(*rsa.PrivateKey)
	if err != nil || !isRSA {
		return nil, bad
	}
	return key, nil
}

type google struct {
	http *http.Client
	key  googleKey

	mu      sync.Mutex
	token   string
	expires time.Time
	types   map[string]machine
}

type machine struct {
	GuestCpus float64 `json:"guestCpus"`
	MemoryMb  int     `json:"memoryMb"`
}

type googleError struct {
	Status  int
	Reason  string
	Message string
}

func (e *googleError) Error() string {
	switch {
	case e.Reason == "invalid_grant" && strings.Contains(strings.ToLower(e.Message), "iat"):
		return "本机时间不准，谷歌云拒绝了请求，请校准系统时间"
	case e.Reason == "invalid_grant":
		return "谷歌云不接受这个密钥，它可能已被删除或停用"
	case e.disabled():
		return "这个项目没有启用需要的 API：" + clip(e.Message, 160)
	case e.Reason == "bytesBilledLimitExceeded":
		return "账单数据太大，查询会超过设定的扫描上限，没有执行"
	}
	return fmt.Sprintf("谷歌云拒绝了请求（%d）：%s", e.Status, clip(e.Message, 160))
}

func (e *googleError) denied() bool {
	return e.Status == 403 && !e.disabled()
}
func (e *googleError) disabled() bool {
	return e.Reason == "SERVICE_DISABLED" || e.Reason == "accessNotConfigured"
}
func (e *googleError) badKey() bool {
	return e.Reason == "invalid_grant" || e.Reason == "invalid_client"
}

func (g *google) authorize(ctx context.Context) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.token != "" && time.Until(g.expires) > time.Minute {
		return g.token, nil
	}
	key, err := g.key.signer()
	if err != nil {
		return "", err
	}
	now := time.Now().Unix()
	part := func(v any) string {
		b, _ := json.Marshal(v)
		return base64.RawURLEncoding.EncodeToString(b)
	}
	text := part(map[string]string{"alg": "RS256", "typ": "JWT", "kid": g.key.PrivateKeyID}) + "." +
		part(map[string]any{"iss": g.key.Email, "scope": googleScopes, "aud": googleToken, "iat": now, "exp": now + 3600})
	sum := sha256.Sum256([]byte(text))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {text + "." + base64.RawURLEncoding.EncodeToString(sig)}}
	r, _ := http.NewRequestWithContext(ctx, "POST", googleToken, strings.NewReader(form.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var v struct {
		Token   string `json:"access_token"`
		Expires int64  `json:"expires_in"`
	}
	if err := g.do(r, &v); err != nil {
		return "", err
	}
	if v.Token == "" {
		return "", errors.New("看不懂谷歌云的回答")
	}
	g.token, g.expires = v.Token, time.Now().Add(time.Duration(v.Expires)*time.Second)
	return g.token, nil
}

func (g *google) do(r *http.Request, out any) error {
	res, err := g.http.Do(r)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, answerLimit))
	if err != nil {
		return err
	}
	if res.StatusCode != 200 {
		return parseGoogleError(res.StatusCode, b)
	}
	if json.Unmarshal(b, out) != nil {
		return errors.New("看不懂谷歌云的回答")
	}
	return nil
}

// parseGoogleError reads both forms: of the token service and of the APIs.
func parseGoogleError(status int, b []byte) error {
	e := &googleError{Status: status}
	var token struct {
		Error       string
		Description string `json:"error_description"`
	}
	if json.Unmarshal(b, &token) == nil && token.Error != "" {
		e.Reason, e.Message = token.Error, token.Description
		return e
	}
	var api struct {
		Error struct {
			Message string
			Errors  []struct{ Reason string }
			Details []struct{ Reason string }
		}
	}
	json.Unmarshal(b, &api)
	e.Message = api.Error.Message
	for _, d := range append(api.Error.Errors, api.Error.Details...) {
		if d.Reason != "" {
			e.Reason = d.Reason
		}
	}
	return e
}

// call asks again when the service is busy or failed.
func (g *google) call(ctx context.Context, method, address string, body, out any) error {
	var err error
	for try := range 4 {
		if try > 0 {
			if sleep(ctx, time.Duration(try*try)*retryAfter) != nil {
				return err
			}
		}
		var token string
		if token, err = g.authorize(ctx); err != nil {
			return err
		}
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		r, e := http.NewRequestWithContext(ctx, method, address, rd)
		if e != nil {
			return e
		}
		r.Header.Set("Authorization", "Bearer "+token)
		if body != nil {
			r.Header.Set("Content-Type", "application/json")
		}
		err = g.do(r, out)
		var no *googleError
		if !errors.As(err, &no) || (no.Status < 500 && no.Status != 429 && no.Reason != "rateLimitExceeded") {
			return err
		}
	}
	return err
}

func (g *google) check(ctx context.Context) error {
	_, err := g.authorize(ctx)
	return err
}

func last(address string) string { return address[strings.LastIndex(address, "/")+1:] }

func (g *google) servers(ctx context.Context, projects []string) []part {
	parts := make([]part, len(projects))
	var wg sync.WaitGroup
	for i, p := range projects {
		wg.Go(func() {
			list, err := g.project(ctx, p)
			for j := range list {
				list[j].Source = "gce:" + p
			}
			parts[i] = part{"gce:" + p, "谷歌云虚拟机 " + p, list, err}
		})
	}
	wg.Wait()
	return parts
}

func (g *google) project(ctx context.Context, project string) ([]Server, error) {
	list := []Server{}
	var missing []string
	page := ""
	for {
		var v struct {
			NextPageToken string
			Unreachables  []string
			Items         map[string]struct {
				Instances []struct {
					ID, Name, Status, Zone, MachineType string
					NetworkInterfaces                   []struct {
						NetworkIP     string
						AccessConfigs []struct{ NatIP string }
					}
					Disks []struct {
						Boot     bool
						Licenses []string
					}
				}
			}
		}
		q := url.Values{"maxResults": {"500"}, "returnPartialSuccess": {"true"}}
		if page != "" {
			q.Set("pageToken", page)
		}
		if err := g.call(ctx, "GET", googleCompute+url.PathEscape(project)+"/aggregated/instances?"+q.Encode(), nil, &v); err != nil {
			return nil, err
		}
		for _, u := range v.Unreachables {
			missing = append(missing, last(u))
		}
		for _, scope := range v.Items {
			for _, i := range scope.Instances {
				s := Server{ID: i.ID, Name: i.Name, Kind: "gce", Status: "changing", Zone: last(i.Zone), Type: last(i.MachineType), Public: []string{}, Private: []string{}}
				s.Region = s.Zone[:max(strings.LastIndex(s.Zone, "-"), 0)]
				s.RegionName = googleRegions[s.Region]
				switch i.Status {
				case "RUNNING":
					s.Status = "running"
				case "TERMINATED", "STOPPED", "SUSPENDED":
					s.Status = "stopped"
				}
				for _, n := range i.NetworkInterfaces {
					s.Private = some(append(s.Private, n.NetworkIP)...)
					for _, a := range n.AccessConfigs {
						s.Public = some(append(s.Public, a.NatIP)...)
					}
				}
				for _, d := range i.Disks {
					if d.Boot && len(d.Licenses) > 0 {
						s.OS = last(d.Licenses[0])
					}
				}
				list = append(list, s)
			}
		}
		if page = v.NextPageToken; page == "" {
			break
		}
	}
	for i := range list {
		m := g.machine(ctx, project, list[i].Zone, list[i].Type)
		list[i].CPU, list[i].Memory = m.GuestCpus, m.MemoryMb
	}
	slices.SortFunc(list, func(a, b Server) int { return strings.Compare(a.ID, b.ID) })
	if len(missing) > 0 {
		return list, errors.New("这些地域没有响应：" + clip(strings.Join(some(missing...), "、"), 160))
	}
	return list, nil
}

var customType = regexp.MustCompile(`custom-(\d+)-(\d+)`)

// machine looks up a type; without an answer its size is left out.
func (g *google) machine(ctx context.Context, project, zone, name string) machine {
	if m := customType.FindStringSubmatch(name); m != nil {
		cpu, _ := strconv.ParseFloat(m[1], 64)
		memory, _ := strconv.Atoi(m[2])
		return machine{cpu, memory}
	}
	key := zone + "/" + name
	g.mu.Lock()
	m, known := g.types[key]
	g.mu.Unlock()
	if known || zone == "" || name == "" {
		return m
	}
	if g.call(ctx, "GET", googleCompute+url.PathEscape(project)+"/zones/"+url.PathEscape(zone)+"/machineTypes/"+url.PathEscape(name), nil, &m) == nil {
		g.mu.Lock()
		if g.types == nil {
			g.types = map[string]machine{}
		}
		g.types[key] = m
		g.mu.Unlock()
	}
	return m
}

var errNoExport = errors.New("没有找到账单导出的数据表")

// export finds the table that the billing account is exported to.
func (g *google) export(ctx context.Context, projects []string) (string, error) {
	var found []string
	var failed error
	for _, p := range projects {
		var sets []string
		err := g.pages(ctx, googleQuery+url.PathEscape(p)+"/datasets", func(b []byte) {
			var v struct {
				Datasets []struct{ DatasetReference struct{ DatasetID string } }
			}
			json.Unmarshal(b, &v)
			for _, d := range v.Datasets {
				sets = append(sets, d.DatasetReference.DatasetID)
			}
		})
		for _, set := range sets {
			if e := g.pages(ctx, googleQuery+url.PathEscape(p)+"/datasets/"+url.PathEscape(set)+"/tables", func(b []byte) {
				var v struct {
					Tables []struct{ TableReference struct{ TableID string } }
				}
				json.Unmarshal(b, &v)
				for _, t := range v.Tables {
					if name := p + "." + set + "." + t.TableReference.TableID; tablePattern.MatchString(name) {
						found = append(found, name)
					}
				}
			}); e != nil && err == nil {
				err = e
			}
		}
		if err != nil && failed == nil {
			failed = err
		}
	}
	switch {
	case len(found) == 1:
		return found[0], nil
	case len(found) > 1:
		return "", errors.New("找到多个账单数据表，请在账号里填写要用的一个：" + strings.Join(found, "、"))
	case failed != nil:
		return "", failed
	}
	return "", errNoExport
}

func (g *google) pages(ctx context.Context, address string, each func([]byte)) error {
	page := ""
	for range 50 {
		var raw json.RawMessage
		if err := g.call(ctx, "GET", address+"?maxResults=1000&pageToken="+url.QueryEscape(page), nil, &raw); err != nil {
			return err
		}
		each(raw)
		var v struct{ NextPageToken string }
		json.Unmarshal(raw, &v)
		if page = v.NextPageToken; page == "" {
			break
		}
	}
	return nil
}

// pacific is where the invoice months of Google begin and end.
var pacific, _ = time.LoadLocation("America/Los_Angeles")

// bills reads all months and days since from in one query. The query runs
// in the project of the key, the table may be elsewhere.
func (g *google) bills(ctx context.Context, table string, from string) (months, days map[string]Costs, err error) {
	if !tablePattern.MatchString(table) {
		return nil, nil, errors.New("账单数据表的写法应为 项目.数据集.gcp_billing_export_v1_…")
	}
	if _, err := time.Parse("2006-01-02", from); err != nil {
		return nil, nil, err
	}
	sql := "SELECT invoice.month, FORMAT_DATE('%F', DATE(usage_start_time, 'America/Los_Angeles')), currency, service.description," +
		" CAST(SUM(CAST(cost AS NUMERIC) + IFNULL((SELECT SUM(CAST(c.amount AS NUMERIC)) FROM UNNEST(credits) c), 0)) AS STRING)" +
		" FROM `" + table + "` WHERE usage_start_time >= TIMESTAMP('" + from + "', 'America/Los_Angeles') GROUP BY 1, 2, 3, 4"
	type answer struct {
		JobComplete  bool
		JobReference struct{ JobID, Location string }
		PageToken    string
		Rows         []struct{ F []struct{ V *string } }
	}
	project := url.PathEscape(g.key.Project)
	var v answer
	err = g.call(ctx, "POST", googleQuery+project+"/queries", map[string]any{"query": sql, "useLegacySql": false, "maximumBytesBilled": strconv.Itoa(scanLimit), "timeoutMs": 20000, "maxResults": 20000}, &v)
	months, days = map[string]Costs{}, map[string]Costs{}
	for err == nil {
		for _, row := range v.Rows {
			f := make([]string, 5)
			for i := range min(len(row.F), 5) {
				if row.F[i].V != nil {
					f[i] = *row.F[i].V
				}
			}
			m, ok := parseMoney(f[4])
			if !ok || len(f[0]) != 6 || len(f[1]) != 10 {
				return nil, nil, errors.New("看不懂谷歌云账单里的数据")
			}
			if m == 0 {
				continue
			}
			for k, to := range map[string]map[string]Costs{f[0][:4] + "-" + f[0][4:]: months, f[1]: days} {
				if to[k] == nil {
					to[k] = Costs{}
				}
				to[k].add(f[2], f[3], m)
			}
		}
		if v.JobComplete && v.PageToken == "" {
			return months, days, nil
		}
		q := url.Values{"timeoutMs": {"20000"}, "maxResults": {"20000"}, "location": {v.JobReference.Location}, "pageToken": {v.PageToken}}
		id := v.JobReference.JobID
		if id == "" {
			return nil, nil, errors.New("看不懂谷歌云的回答")
		}
		ref := v.JobReference
		v = answer{}
		err = g.call(ctx, "GET", googleQuery+project+"/queries/"+url.PathEscape(id)+"?"+q.Encode(), nil, &v)
		if v.JobReference.JobID == "" {
			v.JobReference = ref
		}
	}
	return nil, nil, err
}

var googleRegions = map[string]string{
	"asia-east1": "台湾", "asia-east2": "香港", "asia-northeast1": "东京", "asia-northeast2": "大阪", "asia-northeast3": "首尔",
	"asia-south1": "孟买", "asia-south2": "德里", "asia-southeast1": "新加坡", "asia-southeast2": "雅加达", "australia-southeast1": "悉尼", "australia-southeast2": "墨尔本",
	"europe-west1": "比利时", "europe-west2": "伦敦", "europe-west3": "法兰克福", "europe-west4": "荷兰", "europe-west6": "苏黎世", "europe-west9": "巴黎", "europe-north1": "芬兰", "europe-central2": "华沙",
	"us-central1": "艾奥瓦", "us-east1": "南卡罗来纳", "us-east4": "弗吉尼亚北部", "us-east5": "哥伦布", "us-south1": "达拉斯", "us-west1": "俄勒冈", "us-west2": "洛杉矶", "us-west3": "盐湖城", "us-west4": "拉斯维加斯",
	"northamerica-northeast1": "蒙特利尔", "northamerica-northeast2": "多伦多", "southamerica-east1": "圣保罗",
}
