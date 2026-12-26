package main

import (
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
	ID     string       `json:"id"`             // cpu, memory, disk, in, out, read, write, readops or writeops
	Name   string       `json:"name,omitempty"` // of a disk
	Points [][2]float64 `json:"points"`         // milliseconds and value, in order
	Used   float64      `json:"used,omitempty"` // of a disk, now, in bytes
	Total  float64      `json:"total,omitempty"`
}

// Load is what the monitoring of a cloud knows of a server.
type Load struct {
	From     int64    `json:"from"`
	To       int64    `json:"to"`
	Step     int64    `json:"step"` // milliseconds between points
	Series   []Series `json:"series"`
	Problems []string `json:"problems"`
	Missing  []string `json:"missing"` // memory, disk: only an agent on the server knows them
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

func (s *Service) load(ctx context.Context, id, server, span string) (Load, error) {
	a, err := s.store.Get(id)
	if err != nil {
		return Load{}, err
	}
	want, known := spans[span]
	if !known {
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
	key := server + " " + span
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
		(&google{http: client, key: k}).load(ctx, l, list[i], from, to, want.step)
	} else {
		(&aliyun{http: client, id: a.Key, secret: secret, intl: a.Site == "intl"}).load(ctx, l, list[i], from, to, want.step)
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

func (a *aliyun) load(ctx context.Context, l *loader, s Server, from, to time.Time, step time.Duration) {
	if s.Kind == "swas" {
		a.swasLoad(ctx, l, s, from, to, step)
		return
	}
	l.start("load/ecs", func() ([]Series, error) { return a.ecsLoad(ctx, s, from, to, step) })
	read := func(id, metric string, from time.Time, step time.Duration) func() ([]Series, error) {
		return func() ([]Series, error) {
			dimensions, _ := json.Marshal([]map[string]string{{"instanceId": s.ID}})
			return a.points(ctx, "metrics."+s.Region+".aliyuncs.com", cmsVersion, "DescribeMetricList", id, 1, map[string]string{
				"Namespace": "acs_ecs_dashboard", "MetricName": metric, "Dimensions": string(dimensions)}, from, to, step)
		}
	}
	l.agent("load/cms", "memory", read("memory", "memory_usedutilization", from, step))
	l.agent("load/cms", "disk", read("disk", "diskusage_utilization", from, step))
	l.size(true, false, read("disk", "diskusage_used", to.Add(-sizeSpan), time.Minute))
	l.size(false, true, read("disk", "diskusage_total", to.Add(-sizeSpan), time.Minute))
}

// ecsLoad needs no agent; it covers at most 400 steps.
func (a *aliyun) ecsLoad(ctx context.Context, s Server, from, to time.Time, step time.Duration) ([]Series, error) {
	var v struct {
		MonitorData struct {
			InstanceMonitorData []struct {
				TimeStamp                                      string
				CPU                                            *float64
				InternetRX, InternetTX, IntranetRX, IntranetTX *float64
				BPSRead, BPSWrite                              *float64
			}
		}
	}
	form := "2006-01-02T15:04:05Z"
	err := a.call(ctx, region{RegionId: s.Region}.host("ecs"), ecsVersion, "DescribeInstanceMonitorData", map[string]string{
		"InstanceId": s.ID, "StartTime": from.UTC().Format(form), "EndTime": to.UTC().Format(form), "Period": strconv.Itoa(int(step.Seconds()))}, &v)
	if err != nil {
		return nil, err
	}
	list := []Series{{ID: "cpu"}, {ID: "in"}, {ID: "out"}, {ID: "read"}, {ID: "write"}}
	kbits := 1000 / 8 / step.Seconds() // of a whole step, to bytes a second
	for _, p := range v.MonitorData.InstanceMonitorData {
		at := float64(moment(p.TimeStamp))
		in, out := p.InternetRX, p.InternetTX
		if len(s.Public) == 0 {
			in, out = p.IntranetRX, p.IntranetTX
		}
		for i, x := range []struct {
			value *float64
			scale float64
		}{{p.CPU, 1}, {in, kbits}, {out, kbits}, {p.BPSRead, 1}, {p.BPSWrite, 1}} {
			if x.value != nil {
				list[i].Points = append(list[i].Points, [2]float64{at, *x.value * x.scale})
			}
		}
	}
	return list, nil
}

func (a *aliyun) swasLoad(ctx context.Context, l *loader, s Server, from, to time.Time, step time.Duration) {
	host := region{RegionId: s.Region}.host("swas")
	read := func(metric, id string, scale float64) func() ([]Series, error) {
		return func() ([]Series, error) {
			return a.points(ctx, host, swasVersion, "DescribeMonitorData", id, scale, map[string]string{"RegionId": s.Region, "InstanceId": s.ID, "MetricName": metric}, from, to, step)
		}
	}
	l.start("load/swas", read("CPU_UTILIZATION", "cpu", 1))
	l.start("load/swas", read("VPC_PUBLICIP_INTERNETIN_RATE", "in", 1.0/8))
	l.start("load/swas", read("VPC_PUBLICIP_INTERNETOUT_RATE", "out", 1.0/8))
	l.start("load/swas", read("DISK_READ_IOPS", "readops", 1))
	l.start("load/swas", read("DISK_WRITE_IOPS", "writeops", 1))
	if s.Memory > 0 {
		l.agent("load/swas", "memory", read("MEMORY_ACTUALUSEDSPACE", "memory", 100/float64(s.Memory<<20)))
	}
	if s.Disk > 0 {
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

// points reads one metric of either monitoring service, a line per device.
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
			Device         string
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
			i := slices.IndexFunc(list, func(s Series) bool { return s.Name == p.Device })
			if i < 0 {
				i = len(list)
				list = append(list, Series{ID: id, Name: p.Device})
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

func (g *google) load(ctx context.Context, l *loader, s Server, from, to time.Time, step time.Duration) {
	project := strings.TrimPrefix(s.Source, "gce:")
	read := func(id, metric, more, align string, scale float64) func() ([]Series, error) {
		return func() ([]Series, error) {
			q := url.Values{"filter": {`metric.type = "` + metric + `" AND resource.type = "gce_instance" AND resource.labels.instance_id = "` + s.ID + `"` + more},
				"interval.startTime": {from.UTC().Format(time.RFC3339)}, "interval.endTime": {to.UTC().Format(time.RFC3339)},
				"aggregation.alignmentPeriod": {strconv.Itoa(int(step.Seconds())) + "s"}, "aggregation.perSeriesAligner": {align}, "view": {"FULL"}}
			if align == "ALIGN_RATE" { // of all disks or paths together
				q.Set("aggregation.crossSeriesReducer", "REDUCE_SUM")
			}
			return g.series(ctx, project, id, q, scale)
		}
	}
	const compute, agent = "compute.googleapis.com/instance/", "agent.googleapis.com/"
	l.start("load/google", read("cpu", compute+"cpu/utilization", "", "ALIGN_MEAN", 100))
	l.start("load/google", read("in", compute+"network/received_bytes_count", "", "ALIGN_RATE", 1))
	l.start("load/google", read("out", compute+"network/sent_bytes_count", "", "ALIGN_RATE", 1))
	l.start("load/google", read("read", compute+"disk/read_bytes_count", "", "ALIGN_RATE", 1))
	l.start("load/google", read("write", compute+"disk/write_bytes_count", "", "ALIGN_RATE", 1))
	used := ` AND metric.labels.state = "used"`
	l.agent("load/google", "disk", read("disk", agent+"disk/percent_used", used, "ALIGN_MEAN", 1))
	for _, state := range []string{"used", "free", "reserved"} {
		l.size(state == "used", true, func() ([]Series, error) {
			q := url.Values{"filter": {`metric.type = "` + agent + `disk/bytes_used" AND resource.type = "gce_instance" AND resource.labels.instance_id = "` + s.ID + `" AND metric.labels.state = "` + state + `"`},
				"interval.startTime": {to.Add(-sizeSpan).UTC().Format(time.RFC3339)}, "interval.endTime": {to.UTC().Format(time.RFC3339)},
				"aggregation.alignmentPeriod": {strconv.Itoa(int(sizeSpan.Seconds())) + "s"}, "aggregation.perSeriesAligner": {"ALIGN_MEAN"}, "view": {"FULL"}}
			return g.series(ctx, project, "disk", q, 1)
		})
	}
	l.agent("load/google", "memory", func() ([]Series, error) {
		list, err := read("memory", agent+"memory/percent_used", used, "ALIGN_MEAN", 1)()
		if err == nil && len(list) == 0 && s.Memory > 0 && strings.HasPrefix(s.Type, "e2-") {
			return read("memory", compute+"memory/balloon/ram_used", "", "ALIGN_MEAN", 100/float64(s.Memory<<20))()
		}
		return list, err
	})
}

func (g *google) series(ctx context.Context, project, id string, q url.Values, scale float64) ([]Series, error) {
	list := []Series{}
	for range 10 {
		var v struct {
			NextPageToken string
			TimeSeries    []struct {
				Metric struct{ Labels struct{ Device string } }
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
			name := t.Metric.Labels.Device
			if strings.Contains(name, "loop") {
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
