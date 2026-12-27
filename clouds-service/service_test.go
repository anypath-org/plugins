package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"anypath.org/plugins/clouds-service/fakecloud"

	"github.com/zalando/go-keyring"
)

func TestMain(m *testing.M) {
	keyring.MockInit()
	billingGap, retryAfter = 0, time.Millisecond
	os.Exit(m.Run())
}

// The worked example of Aliyun's documentation of signature version 3.
func TestSign(t *testing.T) {
	r, _ := http.NewRequest("POST", "https://ecs.cn-shanghai.aliyuncs.com/", nil)
	r.URL.RawQuery = query(map[string]string{"RegionId": "cn-shanghai", "ImageId": "win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd"})
	at, _ := time.Parse(time.RFC3339, "2023-10-26T10:22:32Z")
	sign(r, "YourAccessKeyId", "YourAccessKeySecret", "RunInstances", "2014-05-26", "3156853299f313e23d1673dc12e1703d", at)
	if a := r.Header.Get("Authorization"); !strings.HasSuffix(a, "Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0") {
		t.Fatal(a)
	}
	if s := query(map[string]string{"b": "a b*~/中", "a": ""}); s != "a=&b=a%20b%2A~%2F%E4%B8%AD" {
		t.Fatal(s)
	}
}

func TestMoney(t *testing.T) {
	for s, want := range map[string]Money{"1,234.50": 1234_500000, "-11.19": -11_190000, "1.0E-4": 100, "0.0000005": 1, "-0.0000004": 0, "0": 0} {
		if m, ok := parseMoney(s); !ok || m != want {
			t.Errorf("%s: %d", s, m)
		}
	}
	if _, ok := parseMoney("x"); ok {
		t.Error("accepted")
	}
	if s := Money(-1_005000).format("USD"); s != "-$1.01" && s != "-$1.00" {
		t.Error(s)
	}
}

type rig struct {
	*Service
	t       *testing.T
	cloud   *fakecloud.Cloud
	data    string
	mu      sync.Mutex
	told    []string
	english []string
	clock   time.Time
}

func newRig(t *testing.T, cloud *fakecloud.Cloud) *rig {
	r := &rig{t: t, cloud: cloud, data: t.TempDir(), clock: cloud.Today}
	r.open()
	return r
}

func (r *rig) open() {
	transport = func() *http.Transport { return fakecloud.Transport(r.cloud.Address()) }
	s := NewService(r.data, "token", nil, func(_ string, title, body bilingual) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.told = append(r.told, title.zh+"："+body.zh)
		r.english = append(r.english, title.en+": "+body.en)
	})
	if s.broken != nil {
		r.t.Fatal(s.broken)
	}
	s.now = func() time.Time { r.mu.Lock(); defer r.mu.Unlock(); return r.clock }
	r.Service = s
	s.Start()
	r.t.Cleanup(func() { r.close(s) })
}

func (r *rig) close(s *Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, c := range s.clouds {
		c.stop()
		delete(s.clouds, id)
	}
}

func (r *rig) do(name string, v any) (map[string]any, string) {
	r.t.Helper()
	b, _ := json.Marshal(v)
	q := httptest.NewRequest("POST", "/local/"+name, strings.NewReader(string(b)))
	q.Header.Set("X-AnyPath-Token", "token")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, q)
	var out map[string]any
	json.Unmarshal(w.Body.Bytes(), &out)
	e, _ := out["error"].(string)
	if (w.Code == 200) != (e == "") {
		r.t.Fatal(w.Code, w.Body)
	}
	return out, e
}

func (r *rig) must(name string, v any) map[string]any {
	r.t.Helper()
	out, e := r.do(name, v)
	if e != "" {
		r.t.Fatal(name, e)
	}
	return out
}

func (r *rig) result(id string) Result {
	r.Service.mu.Lock()
	c := r.clouds[id]
	r.Service.mu.Unlock()
	if c == nil {
		return Result{Busy: true}
	}
	return c.view()
}

// settle waits until the account has been read.
func (r *rig) settle(id string) Result {
	r.t.Helper()
	for range 1000 {
		if v := r.result(id); !v.Busy && v.Checked != 0 {
			return v
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.t.Fatal("still busy")
	return Result{}
}

func (r *rig) again(id string, later time.Duration) Result {
	r.t.Helper()
	r.mu.Lock()
	r.clock = r.clock.Add(later)
	r.mu.Unlock()
	r.must("refresh", nil)
	return r.settle(id)
}

func (r *rig) notices() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	l := r.told
	r.told = nil
	return l
}

var ali = map[string]any{"kind": "aliyun", "name": "公司", "site": "cn", "key": fakecloud.KeyID, "secret": fakecloud.KeySecret}

func with(m map[string]any, more ...any) map[string]any {
	out := map[string]any{}
	for k, v := range m {
		out[k] = v
	}
	for i := 0; i < len(more); i += 2 {
		out[more[i].(string)] = more[i+1]
	}
	return out
}

var noon = time.Date(2026, 12, 20, 12, 0, 0, 0, beijing)

func newCloud(t *testing.T) *fakecloud.Cloud {
	c := fakecloud.New(noon)
	t.Cleanup(c.Close)
	return c
}

func texts(r Result) (s string) {
	for _, p := range r.Problems {
		s += p.Label + "：" + p.Text + "\n"
	}
	return
}

func TestAliyun(t *testing.T) {
	c := newCloud(t)
	c.Pages = true
	r := newRig(t, c)
	if _, e := r.do("account/save", with(ali, "key", "LTAIanother")); !strings.Contains(e, "找不到这个 AccessKey ID") {
		t.Fatal(e)
	}
	if len(r.store.List()) != 0 {
		t.Fatal("saved a bad key")
	}
	id := r.must("account/save", ali)["id"].(string)
	if _, e := r.do("account/save", ali); e != "已添加过这个账号" {
		t.Fatal(e)
	}
	v := r.settle(id)
	if len(v.Problems) != 0 || len(v.Servers) != 3 {
		t.Fatalf("%+v %+v", v.Problems, v.Servers)
	}
	for _, s := range v.Servers {
		switch s.ID {
		case "i-web1":
			if s.Expires == 0 || s.Public[0] != "47.96.0.10" || s.Private[0] != "172.16.0.8" || s.CPU != 2 || s.Memory != 4096 || s.RegionName != "华东1（杭州）" {
				t.Errorf("%+v", s)
			}
		case "i-job":
			if s.Expires != 0 || s.Status != "stopped" || len(s.Public) != 0 {
				t.Errorf("%+v", s)
			}
		case "swas-1":
			if s.Expires == 0 || s.Memory != 512 {
				t.Errorf("%+v", s)
			}
		}
	}
	if v.Balance.Amount != 1234_500000 || v.Months["2026-12"].Costs.total("CNY") != 220_050000 || v.Days["2026-11-01"].Costs["CNY"]["云服务器 ECS"] != 6_100000 {
		t.Errorf("%+v", v.Balance)
	}
	if len(v.Months) != 12 || len(v.Days) != 50 {
		t.Error(len(v.Months), len(v.Days))
	}
	// Settled periods are not asked for again.
	before := c.Seen("QueryAccountBill")
	r.again(id, 7*time.Hour)
	if n := c.Seen("QueryAccountBill") - before; n < 3 || n > 8 {
		t.Error("asked again for", n)
	}
	// Nothing but queries, and the domestic site.
	if n := c.Seen(`^\S+ (Describe|List|Query)`); n != len(c.Calls) || c.Seen("ap-southeast-1") != 0 {
		t.Error(c.Calls)
	}
	// The secret is neither shown nor readable on the disk.
	b, _ := json.Marshal(r.state())
	files, _ := filepath.Glob(filepath.Join(r.data, "*"))
	for _, f := range files {
		x, _ := os.ReadFile(f)
		b = append(b, x...)
	}
	if strings.Contains(string(b), fakecloud.KeySecret) {
		t.Error("the secret shows")
	}
	// Results outlive a restart, and leave with the account.
	r.close(r.Service)
	r.open()
	if v := r.result(id); len(v.Servers) != 3 {
		t.Error("lost the results")
	}
	r.must("note", map[string]any{"id": id, "server": "i-web1", "text": "官网"})
	r.must("account/remove", map[string]any{"id": id})
	if s := r.store.Snapshot(); len(s.Secrets)+len(s.Notes) != 0 {
		t.Error("left behind", s)
	}
	if _, err := os.Stat(r.cacheFile(id)); err == nil {
		t.Error("the results stayed")
	}
}

func TestInternational(t *testing.T) {
	c := newCloud(t)
	r := newRig(t, c)
	r.settle(r.must("account/save", with(ali, "site", "intl"))["id"].(string))
	if c.Seen(`^business\.ap-southeast-1\.aliyuncs\.com`) == 0 || c.Seen(`^business\.aliyuncs\.com`) != 0 {
		t.Error(c.Calls)
	}
}

func TestPartial(t *testing.T) {
	c := newCloud(t)
	r := newRig(t, c)
	c.Fail["QueryAccountBalance"], c.Fail["QueryAccountBill"], c.Fail["ListRegions"] = "NoPermission", "NotAuthorized", "Forbidden.RAM"
	id := r.must("account/save", ali)["id"].(string)
	v := r.settle(id)
	s := texts(v)
	if len(v.Servers) != 2 || !strings.Contains(s, "费用：没有权限，请给这个 RAM 用户授予 AliyunBSSReadOnlyAccess") || !strings.Contains(s, "轻量应用服务器：没有权限，请给这个 RAM 用户授予 swas-open:ListInstances") || v.Balance != nil {
		t.Fatal(s, v.Servers)
	}
	c.Set(func(c *fakecloud.Cloud) { c.Fail = map[string]string{} })
	if v = r.again(id, 7*time.Hour); len(v.Servers) != 3 || len(v.Problems) != 0 {
		t.Fatal(texts(v))
	}
	// A region or a product that fails keeps what it had; released servers go.
	c.Set(func(c *fakecloud.Cloud) {
		c.Fail = map[string]string{"ListRegions": "ServiceUnavailable"}
		c.Gone = true
	})
	if v = r.again(id, time.Hour); len(v.Servers) != 2 || !strings.Contains(texts(v), "轻量应用服务器") || v.Problems[0].Source != "swas" {
		t.Fatal(texts(v), v.Servers)
	}
	c.Set(func(c *fakecloud.Cloud) {
		c.Fail = map[string]string{"ecs.cn-hangzhou.aliyuncs.com DescribeInstances": "ServiceUnavailable"}
	})
	if v = r.again(id, time.Hour); len(v.Servers) != 2 || !strings.Contains(texts(v), "云服务器 ECS 华东1（杭州）") || v.Problems[0].Since == 0 {
		t.Fatal(texts(v), v.Servers)
	}
	// A key that stopped working keeps the results too.
	c.Set(func(c *fakecloud.Cloud) { c.Fail = map[string]string{"DescribeRegions": "InvalidAccessKeyId.Inactive"} })
	if v = r.again(id, time.Hour); !v.BadKey || len(v.Servers) != 2 || !strings.Contains(texts(v), "已被停用") {
		t.Fatal(texts(v))
	}
}

func TestGoogle(t *testing.T) {
	c := newCloud(t)
	r := newRig(t, c)
	g := map[string]any{"kind": "google", "secret": c.GoogleKey()}
	if _, e := r.do("account/save", with(g, "secret", `{"type":"authorized_user"}`)); !strings.Contains(e, "服务账号") {
		t.Fatal(e)
	}
	id := r.must("account/save", g)["id"].(string)
	v := r.settle(id)
	if len(v.Problems) != 0 || len(v.Servers) != 2 || v.Table != fakecloud.Table {
		t.Fatal(texts(v), v.Servers)
	}
	a, b := v.Servers[0], v.Servers[1]
	if a.CPU != 2 || a.Memory != 2048 || a.Region != "asia-east2" || a.RegionName != "香港" || a.OS != "debian-12-bookworm" || a.Public[0] != "34.92.0.30" || b.CPU != 4 || b.Memory != 5120 || b.Status != "stopped" {
		t.Errorf("%+v %+v", a, b)
	}
	if v.Days["2026-12-19"].Costs.total("USD") != 425000 {
		t.Error(v.Days["2026-12-19"])
	}
	if c.Query["useLegacySql"] != false || c.Query["maximumBytesBilled"] != "2147483648" || !strings.Contains(c.Query["query"].(string), "`"+fakecloud.Table+"`") {
		t.Error(c.Query)
	}
	// The address in the key file is not used, nor kept.
	if c.Seen("evil") != 0 {
		t.Error(c.Calls)
	}
	if s, _ := r.store.Secret(id); strings.Contains(s, "evil") {
		t.Error("kept the address")
	}
	n := c.Seen("POST .*/queries")
	r.again(id, time.Minute)
	if c.Seen("POST .*/queries") != n {
		t.Error("asked for bills again too soon")
	}
	c.Set(func(c *fakecloud.Cloud) { c.NoExport = true })
	if v = r.again(id, 7*time.Hour); !v.NoExport || strings.Contains(texts(v), "费用") || len(v.Servers) != 2 {
		t.Error(texts(v))
	}
	if _, e := r.do("account/save", with(g, "id", id, "secret", "", "projects", "demo-project", "table", "x` WHERE 1=1; --.b.c")); !strings.Contains(e, "写法应为") {
		t.Error(e)
	}
}

func TestAlerts(t *testing.T) {
	c := newCloud(t)
	c.Balance, c.Spike = "50.00", "2026-12-18"
	r := newRig(t, c)
	id := r.must("account/save", with(ali, "low", "100"))["id"].(string)
	r.settle(id)
	got := strings.Join(r.notices(), "\n")
	for _, s := range []string{"余额不足：「公司」的余额是 ¥50.00，低于 ¥100.00。", "服务器即将到期：「web-1」", "单日花费异常：「公司」12月18日花费 ¥62.23，前七天平均 ¥7.33，最多的是云服务器 ECS。"} {
		if !strings.Contains(got, s) {
			t.Errorf("%s\nin\n%s", s, got)
		}
	}
	r.mu.Lock()
	got = strings.Join(r.english, "\n")
	r.mu.Unlock()
	for _, s := range []string{"Low balance: The balance of “公司” is ¥50.00, below ¥100.00.", "Server expiring soon: “web-1”", "Unusual daily cost: “公司” cost ¥62.23 on Dec 18; the seven days before averaged ¥7.33."} {
		if !strings.Contains(got, s) {
			t.Errorf("%s\nin\n%s", s, got)
		}
	}
	r.again(id, 7*time.Hour)
	if l := r.notices(); len(l) != 0 {
		t.Error("told again", l)
	}
	// Failed reads tell nothing, and are no recovery.
	c.Set(func(c *fakecloud.Cloud) { c.Fail["QueryAccountBalance"] = "NoPermission" })
	r.again(id, time.Hour)
	c.Set(func(c *fakecloud.Cloud) { c.Fail = map[string]string{} })
	r.again(id, time.Hour)
	if l := r.notices(); len(l) != 0 {
		t.Error("told again", l)
	}
	// Topped up, then low once more; the last day tells again.
	c.Set(func(c *fakecloud.Cloud) { c.Balance = "500" })
	r.again(id, time.Hour)
	c.Set(func(c *fakecloud.Cloud) { c.Balance = "20" })
	r.again(id, 4*24*time.Hour)
	if l := strings.Join(r.notices(), "\n"); !strings.Contains(l, "¥20.00") || strings.Count(l, "即将到期") != 1 {
		t.Error(l)
	}
	// Renewed: quiet until the new date comes near.
	c.Set(func(c *fakecloud.Cloud) { c.Expires = c.Expires.AddDate(0, 1, 0) })
	r.again(id, time.Hour)
	r.must("settings", map[string]any{"days": 0, "spike": false})
	c.Set(func(c *fakecloud.Cloud) { c.Expires = r.now().Add(time.Hour) })
	r.again(id, time.Hour)
	if l := r.notices(); len(l) != 0 {
		t.Error(l)
	}
}

func TestToken(t *testing.T) {
	r := newRig(t, newCloud(t))
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/local/state", nil))
	if w.Code != 403 {
		t.Error(w.Code)
	}
	if _, e := r.do("nothing", nil); e == "" {
		t.Error("accepted")
	}
	_ = context.Background()
}

// space holds one synced document as the space server does.
type space struct {
	value    string
	revision int
}

// sync does what the page does and returns the last state.
func (r *rig) sync(s *space, force bool) string {
	r.t.Helper()
	for range 5 {
		p := r.must("sync/pull", map[string]any{"value": s.value, "revision": s.revision, "force": force})
		w, _ := p["write"].(string)
		if w == "" {
			return p["state"].(string)
		}
		s.value, s.revision = w, s.revision+1
		r.must("sync/written", map[string]any{"seq": p["seq"]})
		return p["state"].(string)
	}
	return ""
}

func TestSync(t *testing.T) {
	c := newCloud(t)
	a, b := newRig(t, c), newRig(t, c)
	s := &space{}
	if _, e := a.do("sync/pull", map[string]any{}); e == "" {
		t.Fatal("syncs without being asked to")
	}
	id := a.must("account/save", ali)["id"].(string)
	a.settle(id)
	key := a.must("sync/start", nil)["key"].(string)
	if a.sync(s, false) != "ok" || s.revision != 1 {
		t.Fatal(s)
	}
	for _, w := range []string{fakecloud.KeyID, fakecloud.KeySecret, "公司", strings.ReplaceAll(key, "-", "")} {
		if strings.Contains(s.value, w) {
			t.Error("shows", w)
		}
	}
	// Nothing changed, nothing is written.
	a.sync(s, false)
	if s.revision != 1 {
		t.Error("wrote again")
	}
	// Wrong keys change nothing.
	typo := strings.Replace(key, key[:1], map[bool]string{true: "1", false: "0"}[key[0] == '0'], 1)
	other := formatKey([]byte("0123456789abcdef"))
	for text, want := range map[string]string{typo: "有错字", other: "不是这份同步数据的密钥", "abc": "28 个"} {
		if _, e := b.do("sync/join", map[string]any{"text": text, "value": s.value}); !strings.Contains(e, want) {
			t.Error(text, e)
		}
	}
	if b.store.Snapshot().Sync.On {
		t.Error("joined with a wrong key")
	}
	// B has an account and a note of its own; both computers end up equal.
	gid := b.must("account/save", map[string]any{"kind": "google", "secret": c.GoogleKey()})["id"].(string)
	b.must("sync/join", map[string]any{"text": strings.ToLower(strings.ReplaceAll(key, "-", " ")), "value": s.value})
	b.sync(s, false)
	b.settle(id)
	if len(b.store.List()) != 2 {
		t.Fatal(b.store.List())
	}
	if x, _ := b.store.Secret(id); x != fakecloud.KeySecret {
		t.Error("the secret did not arrive")
	}
	a.sync(s, false)
	a.settle(gid)
	// Both change at the same time: different items are both kept.
	old := *s
	a.must("note", map[string]any{"id": id, "server": "i-web1", "text": "官网"})
	b.must("account/remove", map[string]any{"id": gid})
	if !b.store.Snapshot().Sync.Dirty {
		t.Error("the change is not marked")
	}
	a.sync(s, false)
	b.sync(s, false)
	a.sync(s, false)
	x, y := a.store.Snapshot(), b.store.Snapshot()
	if len(a.store.List()) != 1 || x.Notes[id+"/i-web1"].Text != "官网" || y.Notes[id+"/i-web1"].Text != "官网" || y.Sync.Dirty {
		t.Errorf("%+v\n%+v", x, y)
	}
	if a.result(gid).Checked != 0 {
		t.Error("the removed account is still read")
	}
	// An old copy or none is not taken; the user may write anew.
	now := *s
	if st := a.sync(&old, false); st != "old" {
		t.Error(st)
	}
	if st := a.sync(&space{}, false); st != "empty" {
		t.Error(st)
	}
	if len(a.store.List()) != 1 {
		t.Error("changed by an old copy")
	}
	*s = old
	if a.sync(s, true) != "ok" || b.sync(s, false) != "ok" || len(b.store.List()) != 1 || s.value == now.value {
		t.Error("did not write anew")
	}
	// Another key on the server locks, and stopping keeps the accounts.
	a.must("sync/stop", nil)
	a.must("sync/start", nil)
	a.sync(s, true)
	if st := b.sync(s, false); st != "locked" {
		t.Error(st)
	}
	b.must("sync/stop", nil)
	if len(b.store.List()) != 1 {
		t.Error("lost accounts")
	}
	// A changed byte does not pass.
	k, _ := a.store.syncKey()
	if _, err := openDocument(k, s.value[:80]+"AAAA"+s.value[84:]); err != errWrongKey {
		t.Error(err)
	}
}

func TestSyncKey(t *testing.T) {
	for range 200 {
		k := []byte(newID())
		text := formatKey(k)
		got, err := parseKey(text)
		if err != nil || string(got) != string(k) || len(text) != 34 {
			t.Fatal(text, err)
		}
	}
}
