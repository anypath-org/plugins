package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Series is one line of a chart. Shares are percentages, rates are bytes or
// operations per second.
type Series struct {
	ID     string       `json:"id"`             // see groups
	Name   string       `json:"name,omitempty"` // of a disk
	Points [][2]float64 `json:"points"`         // milliseconds and value, in order
	Used   float64      `json:"used,omitempty"` // of a disk, now, in bytes
	Total  float64      `json:"total,omitempty"`
}

// The series of each group. Those of a cloud or a server without them are
// left out:
//
//	overview  cpu load1 memory in out read write readops writeops disk
//	cpu       cpu load1 load5 load15 user system wait other running processes
//	memory    memory memused memcache memfree swap
//	disk      read write readops writeops busy disk
//	network   in out lanin lanout packetsin packetsout tcpopen tcpother
var groups = []string{"overview", "cpu", "memory", "disk", "network"}

// Load is what the monitoring of a cloud knows of a server.
type Load struct {
	From     int64    `json:"from"`
	To       int64    `json:"to"`
	Step     int64    `json:"step"` // milliseconds between points
	Series   []Series `json:"series"`
	Problems []string `json:"problems"`
	Missing  []string `json:"missing"` // what only an agent on the server knows: memory, disk, load, cpuparts, memparts, packets or tcp
}

var spans = map[string]struct{ length, step time.Duration }{
	"1h":  {time.Hour, time.Minute},
	"24h": {24 * time.Hour, 10 * time.Minute},
	"7d":  {7 * 24 * time.Hour, time.Hour},
}

// Reading costs quota with both clouds, so it happens only when a server is
// opened, and not again within a minute.
const loadKept = time.Minute

type keptLoad struct {
	load Load
	at   time.Time
}

// loader collects the answers of several requests.
type loader struct {
	Load
	mu    sync.Mutex
	wg    sync.WaitGroup
	sizes map[string]*[2]float64 // by disk, used and total bytes
}

// size reads the space of the disks. A failure only leaves it out: the
// shares, read with the same permission, tell the reason.
func (l *loader) size(used, total bool, f func() ([]Series, error)) {
	l.wg.Go(func() {
		list, err := f()
		if err != nil {
			return
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.sizes == nil {
			l.sizes = map[string]*[2]float64{}
		}
		for _, s := range list {
			if len(s.Points) == 0 {
				continue
			}
			value := slices.MaxFunc(s.Points, func(a, b [2]float64) int { return int(a[0] - b[0]) })[1]
			if l.sizes[s.Name] == nil {
				l.sizes[s.Name] = &[2]float64{}
			}
			if used {
				l.sizes[s.Name][0] += value
			}
			if total {
				l.sizes[s.Name][1] += value
			}
		}
	})
}

// sizeSpan is how far back the newest size is looked for.
const sizeSpan = 15 * time.Minute

func (l *loader) start(source string, f func() ([]Series, error)) {
	l.wg.Go(func() {
		list, err := f()
		l.mu.Lock()
		defer l.mu.Unlock()
		if err != nil {
			if t := explain(source, err); !slices.Contains(l.Problems, t) {
				l.Problems = append(l.Problems, t)
			}
			return
		}
		for _, s := range list {
			if s.Points = l.thin(s.Points); len(s.Points) > 0 {
				l.Series = append(l.Series, s)
			}
		}
	})
}

// agent is like start, for what is missing when no agent runs.
func (l *loader) agent(source, id string, f func() ([]Series, error)) {
	l.start(source, func() ([]Series, error) {
		list, err := f()
		if err == nil && !slices.ContainsFunc(list, func(s Series) bool { return len(s.Points) > 0 }) {
			l.mu.Lock()
			l.Missing = append(l.Missing, id)
			l.mu.Unlock()
		}
		return list, err
	})
}

// thin puts the points in order and averages those of the same step.
func (l *loader) thin(points [][2]float64) [][2]float64 {
	points = slices.DeleteFunc(points, func(p [2]float64) bool { return int64(p[0]) < l.From || int64(p[0]) > l.To })
	slices.SortFunc(points, func(a, b [2]float64) int { return int(a[0] - b[0]) })
	out := [][2]float64{}
	last, n := int64(-1), 0.0
	for _, p := range points {
		k := (int64(p[0]) - l.From) / l.Step
		if k == last {
			q := &out[len(out)-1]
			q[1] = (q[1]*n + p[1]) / (n + 1)
			n++
			continue
		}
		last, n = k, 1
		out = append(out, p)
	}
	return out
}

// merged adds the lines up under the names that to gives them; an empty one
// leaves a line out. With all, a moment counts only when every line has it.
func merged(list []Series, all bool, to func(name string) string) []Series {
	type sum struct {
		value float64
		lines int
	}
	out, sums, lines := []Series{}, map[string]map[float64]sum{}, map[string]int{}
	for _, s := range list {
		id := to(s.Name)
		if id == "" || len(s.Points) == 0 {
			continue
		}
		if sums[id] == nil {
			sums[id] = map[float64]sum{}
			out = append(out, Series{ID: id})
		}
		lines[id]++
		for _, p := range s.Points {
			v := sums[id][p[0]]
			sums[id][p[0]] = sum{v.value + p[1], v.lines + 1}
		}
	}
	for i := range out {
		id := out[i].ID
		for at, v := range sums[id] {
			if !all || v.lines == lines[id] {
				out[i].Points = append(out[i].Points, [2]float64{at, v.value})
			}
		}
	}
	return out
}

// connections tells open TCP connections from the others.
func connections(list []Series) []Series {
	summed := slices.ContainsFunc(list, func(s Series) bool { return s.Name == "NON_ESTABLISHED" })
	return merged(list, false, func(state string) string {
		switch state = strings.ToUpper(state); {
		case state == "ESTABLISHED":
			return "tcpopen"
		case state == "TCP_TOTAL" || summed && state != "NON_ESTABLISHED":
			return ""
		}
		return "tcpother"
	})
}

func (s *Service) load(ctx context.Context, id, server, span, group string) (Load, error) {
	a, err := s.store.Get(id)
	if err != nil {
		return Load{}, err
	}
	want, known := spans[span]
	if group == "" {
		group = groups[0]
	}
	if !known || !slices.Contains(groups, group) {
		return Load{}, errors.New("请求无效")
	}
	s.mu.Lock()
	c := s.clouds[id]
	s.mu.Unlock()
	if c == nil {
		return Load{}, errors.New("账号还没有读取")
	}
	list := c.view().Servers
	i := slices.IndexFunc(list, func(v Server) bool { return v.ID == server })
	if i < 0 {
		return Load{}, errors.New("没有这台服务器，请刷新后再试")
	}
	now := s.now()
	key := server + " " + span + " " + group
	c.mu.Lock()
	for k, v := range c.loads {
		if now.Sub(v.at) >= loadKept {
			delete(c.loads, k)
		}
	}
	old, fresh := c.loads[key]
	c.mu.Unlock()
	if fresh {
		return old.load, nil
	}
	secret, err := s.store.Secret(id)
	if err != nil {
		return Load{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	to := now.Truncate(time.Minute)
	from := to.Add(-want.length)
	l := &loader{Load: Load{From: from.UnixMilli(), To: to.UnixMilli(), Step: want.step.Milliseconds(), Series: []Series{}, Problems: []string{}, Missing: []string{}}}
	client := s.client(s.store.Snapshot().Direct[id])
	if a.Kind == "google" {
		k, err := parseGoogleKey(secret)
		if err != nil {
			return Load{}, err
		}
		(&google{http: client, key: k}).load(ctx, l, list[i], group, from, to, want.step)
	} else {
		(&aliyun{http: client, id: a.Key, secret: secret, intl: a.Site == "intl"}).load(ctx, l, list[i], group, from, to, want.step)
	}
	l.wg.Wait()
	for i := range l.Series {
		d := &l.Series[i]
		if z := l.sizes[d.Name]; d.ID == "disk" && z != nil && z[0] > 0 && z[1] >= z[0] {
			d.Used, d.Total = z[0], z[1]
		}
	}
	slices.SortFunc(l.Series, func(a, b Series) int {
		if a.ID != b.ID {
			return strings.Compare(a.ID, b.ID)
		}
		return strings.Compare(a.Name, b.Name)
	})
	if len(l.Missing) == 1 && l.Missing[0] == "load" {
		l.Missing = []string{} // the agent runs, on Windows, which has no load
	}
	slices.Sort(l.Missing)
	slices.Sort(l.Problems)
	if len(l.Problems) == 0 {
		c.mu.Lock()
		if c.loads == nil {
			c.loads = map[string]keptLoad{}
		}
		c.loads[key] = keptLoad{l.Load, now}
		c.mu.Unlock()
	}
	return l.Load, nil
}

// ---- Aliyun ----

const cmsVersion = "2019-01-01"

func (a *aliyun) load(ctx context.Context, l *loader, s Server, group string, from, to time.Time, step time.Duration) {
	if s.Kind == "swas" {
		a.swasLoad(ctx, l, s, group, from, to, step)
		return
	}
	read := func(id, metric string, from time.Time, step time.Duration) func() ([]Series, error) {
		return func() ([]Series, error) {
			dimensions, _ := json.Marshal([]map[string]string{{"instanceId": s.ID}})
			return a.points(ctx, "metrics."+s.Region+".aliyuncs.com", cmsVersion, "DescribeMetricList", id, 1, map[string]string{
				"Namespace": "acs_ecs_dashboard", "MetricName": metric, "Dimensions": string(dimensions)}, from, to, step)
		}
	}
	agent := func(missing, id, metric string) { l.agent("load/cms", missing, read(id, metric, from, step)) }
	more := func(id, metric string) { l.start("load/cms", read(id, metric, from, step)) }
	if group != "memory" {
		l.start("load/ecs", func() ([]Series, error) {
			list, err := a.ecsLoad(ctx, s, from, to, step)
			return slices.DeleteFunc(list, func(v Series) bool { return !slices.Contains(ecsSeries[group], v.ID) }), err
		})
	}
	if group == "overview" || group == "memory" {
		agent("memory", "memory", "memory_usedutilization")
	}
	if group == "overview" || group == "cpu" {
		agent("load", "load1", "load_1m")
	}
	if group == "overview" || group == "disk" {
		agent("disk", "disk", "diskusage_utilization")
		l.size(true, false, read("disk", "diskusage_used", to.Add(-sizeSpan), time.Minute))
		l.size(false, true, read("disk", "diskusage_total", to.Add(-sizeSpan), time.Minute))
	}
	switch group {
	case "cpu":
		more("load5", "load_5m")
		more("load15", "load_15m")
		agent("cpuparts", "user", "cpu_user")
		more("system", "cpu_system")
		more("wait", "cpu_wait")
		more("other", "cpu_other")
	case "memory":
		// What is used without being needed by programs is the cache.
		l.agent("load/cms", "memparts", func() ([]Series, error) {
			var needed, all []Series
			var e1, e2 error
			var wg sync.WaitGroup
			wg.Go(func() { needed, e1 = read("memused", "memory_actualusedspace", from, step)() })
			wg.Go(func() { all, e2 = read("", "memory_usedspace", from, step)() })
			wg.Wait()
			if err := cmp.Or(e1, e2); err != nil {
				return nil, err
			}
			if len(needed) == 0 || len(all) == 0 {
				return needed, nil
			}
			cache := merged(append(scaled(needed, -1), all...), true, func(string) string { return "memcache" })
			return append(needed, cache...), nil
		})
		more("memfree", "memory_freespace")
	case "network":
		for id, metric := range map[string]string{"packetsin": "networkin_packages", "packetsout": "networkout_packages"} {
			l.agent("load/cms", "packets", func() ([]Series, error) {
				list, err := read(id, metric, from, step)()
				return merged(list, false, func(card string) string {
					if virtual(card) {
						return ""
					}
					return id
				}), err
			})
		}
		l.agent("load/cms", "tcp", func() ([]Series, error) {
			list, err := read("tcp", "net_tcpconnection", from, step)()
			return connections(list), err
		})
	}
}

var ecsSeries = map[string][]string{
	"overview": {"cpu", "in", "out", "read", "write"},
	"cpu":      {"cpu"},
	"disk":     {"read", "write", "readops", "writeops"},
	"network":  {"in", "out", "lanin", "lanout"},
}

// virtual tells network cards whose traffic passes a real one too, or none.
func virtual(card string) bool {
	return slices.ContainsFunc([]string{"lo", "docker", "veth", "br-", "virbr", "cni", "flannel", "cali", "tun"}, func(p string) bool { return strings.HasPrefix(card, p) })
}

// ecsLoad needs no agent; it covers at most 400 steps.
func (a *aliyun) ecsLoad(ctx context.Context, s Server, from, to time.Time, step time.Duration) ([]Series, error) {
	var v struct {
		MonitorData struct {
			InstanceMonitorData []struct {
				TimeStamp                                      string
				CPU                                            *float64
				InternetRX, InternetTX, IntranetRX, IntranetTX *float64
				BPSRead, BPSWrite, IOPSRead, IOPSWrite         *float64
			}
		}
	}
	form := "2006-01-02T15:04:05Z"
	err := a.call(ctx, region{RegionId: s.Region}.host("ecs"), ecsVersion, "DescribeInstanceMonitorData", map[string]string{
		"InstanceId": s.ID, "StartTime": from.UTC().Format(form), "EndTime": to.UTC().Format(form), "Period": strconv.Itoa(int(step.Seconds()))}, &v)
	if err != nil {
		return nil, err
	}
	list := []Series{{ID: "cpu"}, {ID: "in"}, {ID: "out"}, {ID: "read"}, {ID: "write"}, {ID: "readops"}, {ID: "writeops"}, {ID: "lanin"}, {ID: "lanout"}}
	kbits := 1000 / 8 / step.Seconds() // of a whole step, to bytes a second
	for _, p := range v.MonitorData.InstanceMonitorData {
		at := float64(moment(p.TimeStamp))
		in, out, lanin, lanout := p.InternetRX, p.InternetTX, p.IntranetRX, p.IntranetTX
		if len(s.Public) == 0 {
			in, out, lanin, lanout = lanin, lanout, nil, nil
		}
		for i, x := range []struct {
			value *float64
			scale float64
		}{{p.CPU, 1}, {in, kbits}, {out, kbits}, {p.BPSRead, 1}, {p.BPSWrite, 1}, {p.IOPSRead, 1}, {p.IOPSWrite, 1}, {lanin, kbits}, {lanout, kbits}} {
			if x.value != nil {
				list[i].Points = append(list[i].Points, [2]float64{at, *x.value * x.scale})
			}
		}
	}
	return list, nil
}

func (a *aliyun) swasLoad(ctx context.Context, l *loader, s Server, group string, from, to time.Time, step time.Duration) {
	host := region{RegionId: s.Region}.host("swas")
	read := func(metric, id string, scale float64) func() ([]Series, error) {
		return func() ([]Series, error) {
			return a.points(ctx, host, swasVersion, "DescribeMonitorData", id, scale, map[string]string{"RegionId": s.Region, "InstanceId": s.ID, "MetricName": metric}, from, to, step)
		}
	}
	is := func(g string) bool { return group == "overview" || group == g }
	if is("cpu") {
		l.start("load/swas", read("CPU_UTILIZATION", "cpu", 1))
	}
	if is("network") {
		l.start("load/swas", read("VPC_PUBLICIP_INTERNETIN_RATE", "in", 1.0/8))
		l.start("load/swas", read("VPC_PUBLICIP_INTERNETOUT_RATE", "out", 1.0/8))
	}
	if is("disk") {
		l.start("load/swas", read("DISK_READ_IOPS", "readops", 1))
		l.start("load/swas", read("DISK_WRITE_IOPS", "writeops", 1))
	}
	if is("memory") && s.Memory > 0 {
		l.agent("load/swas", "memory", read("MEMORY_ACTUALUSEDSPACE", "memory", 100/float64(s.Memory<<20)))
	}
	if is("disk") && s.Disk > 0 {
		whole := s.Disk * (1 << 30)
		l.agent("load/swas", "disk", func() ([]Series, error) {
			list, err := read("DISKUSAGE_USED", "disk", 100/whole)()
			l.size(true, false, func() ([]Series, error) { return scaled(list, whole/100), err })
			l.size(false, true, func() ([]Series, error) { return []Series{{Points: [][2]float64{{0, whole}}}}, err })
			return list, err
		})
	}
}

func scaled(list []Series, by float64) []Series {
	out := []Series{}
	for _, s := range list {
		points := slices.Clone(s.Points)
		for i := range points {
			points[i][1] *= by
		}
		out = append(out, Series{Name: s.Name, Points: points})
	}
	return out
}

// points reads one metric of either monitoring service, a line per device or
// state.
func (a *aliyun) points(ctx context.Context, host, version, action, id string, scale float64, params map[string]string, from, to time.Time, step time.Duration) ([]Series, error) {
	if step == 10*time.Minute {
		step = 15 * time.Minute // not among theirs
	}
	if version == swasVersion {
		step = min(step, 15*time.Minute)
	}
	params["StartTime"], params["EndTime"] = strconv.FormatInt(from.UnixMilli(), 10), strconv.FormatInt(to.UnixMilli(), 10)
	params["Period"], params["Length"] = strconv.Itoa(int(step.Seconds())), "1000"
	list := []Series{}
	for range 10 {
		var v struct{ Datapoints, NextToken string }
		if err := a.call(ctx, host, version, action, params, &v); err != nil {
			return nil, err
		}
		var points []struct {
			Timestamp      float64
			Average, Value *float64
			Device, State  string
		}
		if v.Datapoints != "" && json.Unmarshal([]byte(v.Datapoints), &points) != nil {
			return nil, errors.New("看不懂阿里云的监控数据")
		}
		for _, p := range points {
			value := p.Average
			if value == nil {
				value = p.Value
			}
			if value == nil {
				continue
			}
			name := cmp.Or(p.Device, p.State)
			i := slices.IndexFunc(list, func(s Series) bool { return s.Name == name })
			if i < 0 {
				i = len(list)
				list = append(list, Series{ID: id, Name: name})
			}
			list[i].Points = append(list[i].Points, [2]float64{p.Timestamp, *value * scale})
		}
		if v.NextToken == "" || v.NextToken == params["NextToken"] {
			break
		}
		params["NextToken"] = v.NextToken
	}
	return list, nil
}

// ---- Google ----

const googleMonitoring = "https://monitoring.googleapis.com/v3/projects/"

func (g *google) load(ctx context.Context, l *loader, s Server, group string, from, to time.Time, step time.Duration) {
	project := strings.TrimPrefix(s.Source, "gce:")
	type query struct {
		id, metric, only string // only limits the labels
		align, reduce    string // over time, and over the lines
		by               string // the label to keep a line for each value of
		scale            float64
	}
	read := func(v query, from time.Time, step time.Duration) ([]Series, error) {
		q := url.Values{"filter": {`metric.type = "` + v.metric + `" AND resource.type = "gce_instance" AND resource.labels.instance_id = "` + s.ID + `"` + v.only},
			"interval.startTime": {from.UTC().Format(time.RFC3339)}, "interval.endTime": {to.UTC().Format(time.RFC3339)},
			"aggregation.alignmentPeriod": {strconv.Itoa(int(step.Seconds())) + "s"}, "aggregation.perSeriesAligner": {cmp.Or(v.align, "ALIGN_MEAN")}, "view": {"FULL"}}
		if v.reduce != "" {
			q.Set("aggregation.crossSeriesReducer", v.reduce)
			if v.by != "" {
				q.Set("aggregation.groupByFields", "metric.labels."+v.by)
			}
		}
		return g.series(ctx, project, v.id, cmp.Or(v.by, "device"), q, cmp.Or(v.scale, 1))
	}
	const source, compute, agent = "load/google", "compute.googleapis.com/instance/", "agent.googleapis.com/"
	one := func(v query) func() ([]Series, error) {
		return func() ([]Series, error) { return read(v, from, step) }
	}
	// total is the rate of all disks or paths together.
	total := func(id, metric string) {
		l.start(source, one(query{id: id, metric: compute + metric, align: "ALIGN_RATE", reduce: "REDUCE_SUM"}))
	}
	// states reads a line for each state and sums them up as to tells.
	states := func(missing string, v query, to func(string) string) {
		l.agent(source, missing, func() ([]Series, error) {
			list, err := read(v, from, step)
			return merged(list, false, to), err
		})
	}
	used := ` AND metric.labels.state = "used"`
	is := func(g string) bool { return group == "overview" || group == g }
	if is("cpu") {
		l.start(source, one(query{id: "cpu", metric: compute + "cpu/utilization", scale: 100}))
		l.agent(source, "load", one(query{id: "load1", metric: agent + "cpu/load_1m"}))
	}
	if is("network") {
		total("in", "network/received_bytes_count")
		total("out", "network/sent_bytes_count")
	}
	if is("disk") {
		total("read", "disk/read_bytes_count")
		total("write", "disk/write_bytes_count")
		l.agent(source, "disk", one(query{id: "disk", metric: agent + "disk/percent_used", only: used}))
		for _, state := range []string{"used", "free", "reserved"} {
			l.size(state == "used", true, func() ([]Series, error) {
				return read(query{id: "disk", metric: agent + "disk/bytes_used", only: ` AND metric.labels.state = "` + state + `"`}, to.Add(-sizeSpan), sizeSpan)
			})
		}
	}
	if is("memory") {
		l.agent(source, "memory", func() ([]Series, error) {
			list, err := read(query{id: "memory", metric: agent + "memory/percent_used", only: used}, from, step)
			if err == nil && len(list) == 0 && s.Memory > 0 && strings.HasPrefix(s.Type, "e2-") {
				return read(query{id: "memory", metric: compute + "memory/balloon/ram_used", scale: 100 / float64(s.Memory<<20)}, from, step)
			}
			return list, err
		})
	}
	switch group {
	case "cpu":
		l.start(source, one(query{id: "load5", metric: agent + "cpu/load_5m"}))
		l.start(source, one(query{id: "load15", metric: agent + "cpu/load_15m"}))
		// Some agents write a line for every core.
		states("cpuparts", query{metric: agent + "cpu/utilization", reduce: "REDUCE_MEAN", by: "cpu_state"}, func(state string) string {
			switch state {
			case "idle":
				return ""
			case "user", "nice":
				return "user"
			case "system", "wait":
				return state
			}
			return "other"
		})
		// Only on Linux, so its absence says nothing.
		l.start(source, func() ([]Series, error) {
			list, err := read(query{metric: agent + "processes/count_by_state", reduce: "REDUCE_SUM", by: "state"}, from, step)
			return append(merged(list, false, func(string) string { return "processes" }), merged(list, false, func(state string) string {
				if state == "running" {
					return state
				}
				return ""
			})...), err
		})
	case "memory":
		states("memparts", query{metric: agent + "memory/bytes_used", reduce: "REDUCE_SUM", by: "state"}, func(state string) string {
			switch state {
			case "used", "free":
				return "mem" + state
			}
			return "memcache"
		})
		// Only where swap is set up.
		l.start(source, one(query{id: "swap", metric: agent + "swap/percent_used", only: used, reduce: "REDUCE_MEAN"}))
	case "disk":
		total("readops", "disk/read_ops_count")
		total("writeops", "disk/write_ops_count")
		// Milliseconds in every second, of the busiest one.
		l.start(source, one(query{id: "busy", metric: agent + "disk/io_time", align: "ALIGN_RATE", reduce: "REDUCE_MAX", scale: .1}))
	case "network":
		total("packetsin", "network/received_packets_count")
		total("packetsout", "network/sent_packets_count")
		l.agent(source, "tcp", func() ([]Series, error) {
			list, err := read(query{metric: agent + "network/tcp_connections", only: ` AND metric.labels.port = "all"`, reduce: "REDUCE_SUM", by: "tcp_state"}, from, step)
			return connections(list), err
		})
	}
}

// series reads one metric, a line for each value of the label.
func (g *google) series(ctx context.Context, project, id, label string, q url.Values, scale float64) ([]Series, error) {
	list := []Series{}
	for range 10 {
		var v struct {
			NextPageToken string
			TimeSeries    []struct {
				Metric struct{ Labels map[string]string }
				Points []struct {
					Interval struct{ EndTime string }
					Value    struct {
						DoubleValue *float64
						Int64Value  *string
					}
				}
			}
		}
		err := g.call(ctx, "GET", googleMonitoring+url.PathEscape(project)+"/timeSeries?"+q.Encode(), nil, &v)
		var no *googleError
		if errors.As(err, &no) && no.Status == 404 {
			return list, nil // the agent never wrote this metric in the project
		}
		if err != nil {
			return nil, err
		}
		for _, t := range v.TimeSeries {
			name := t.Metric.Labels[label]
			if label == "device" && strings.Contains(name, "loop") {
				continue // images of installed programs, always full
			}
			i := slices.IndexFunc(list, func(s Series) bool { return s.Name == name })
			if i < 0 {
				i = len(list)
				list = append(list, Series{ID: id, Name: name})
			}
			for _, p := range t.Points {
				value := 0.0
				if p.Value.DoubleValue != nil {
					value = *p.Value.DoubleValue
				} else if p.Value.Int64Value != nil {
					value, _ = strconv.ParseFloat(*p.Value.Int64Value, 64)
				}
				list[i].Points = append(list[i].Points, [2]float64{float64(moment(p.Interval.EndTime)), value * scale})
			}
		}
		if v.NextPageToken == "" {
			break
		}
		q.Set("pageToken", v.NextPageToken)
	}
	return list, nil
}
