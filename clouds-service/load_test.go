package main

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"anypath.org/plugins/clouds-service/fakecloud"
)

func (r *rig) load(id, server, span string) Load {
	r.t.Helper()
	b, _ := json.Marshal(r.must("load", map[string]any{"id": id, "server": server, "span": span}))
	var l Load
	json.Unmarshal(b, &l)
	return l
}

func newest(l Load, id, name string) float64 {
	for _, s := range l.Series {
		if s.ID == id && s.Name == name && len(s.Points) > 0 {
			return math.Round(s.Points[len(s.Points)-1][1]*10) / 10
		}
	}
	return -1
}

// diskSpace is the used and total GiB of a disk.
func diskSpace(l Load, name string) [2]float64 {
	for _, s := range l.Series {
		if s.ID == "disk" && s.Name == name {
			return [2]float64{math.Round(s.Used/(1<<30)*10) / 10, math.Round(s.Total/(1<<30)*10) / 10}
		}
	}
	return [2]float64{}
}

func inOrder(t *testing.T, l Load) {
	t.Helper()
	for _, s := range l.Series {
		for i, p := range s.Points {
			if i > 0 && p[0] <= s.Points[i-1][0] || int64(p[0]) < l.From || int64(p[0]) > l.To {
				t.Fatal(s.ID, "out of order or range at", i)
			}
		}
	}
}

func TestAliyunLoad(t *testing.T) {
	c := newCloud(t)
	r := newRig(t, c)
	id := r.must("account/save", ali)["id"].(string)
	r.settle(id)
	for span, points := range map[string]int{"1h": 60, "24h": 144, "7d": 168} {
		l := r.load(id, "i-web1", span)
		if len(l.Problems) != 0 || len(l.Missing) != 0 || len(l.Series[0].Points) != points {
			t.Fatalf("%s %v %v %d", span, l.Problems, l.Missing, len(l.Series[0].Points))
		}
		inOrder(t, l)
		// 8 kbit in every second are 1000 bytes a second.
		if newest(l, "in", "") != 1000 || newest(l, "out", "") != 10000 || newest(l, "read", "") != 4096 || newest(l, "memory", "") != 61.5 || newest(l, "disk", "/dev/vdb1") != 92.5 {
			t.Fatalf("%+v", l)
		}
		if diskSpace(l, "/dev/vda1") != [2]float64{16.5, 40} || diskSpace(l, "/dev/vdb1")[1] != 2048 {
			t.Fatal(diskSpace(l, "/dev/vda1"), diskSpace(l, "/dev/vdb1"))
		}
	}
	l := r.load(id, "swas-1", "7d")
	if diskSpace(l, "") != [2]float64{5, 20} {
		t.Fatal(diskSpace(l, ""))
	}
	inOrder(t, l)
	// 128 MiB of 512, 5 GiB of 20; bits become bytes.
	if newest(l, "cpu", "") != 7.5 || newest(l, "memory", "") != 25 || newest(l, "disk", "") != 25 || newest(l, "in", "") != 1000 || newest(l, "readops", "") != 3 || len(l.Series[0].Points) > 170 {
		t.Fatalf("%+v", l)
	}
	if c.Seen(`^ecs\.cn-hangzhou\.aliyuncs\.com DescribeInstanceMonitorData`) != 3 || c.Seen(`^metrics\.cn-hangzhou\.aliyuncs\.com DescribeMetricList`) != 12 || c.Seen(`^swas\.cn-hongkong\.aliyuncs\.com DescribeMonitorData`) != 7 {
		t.Error(c.Calls)
	}
	// Asked again at once, it answers from memory.
	n := len(c.Calls)
	r.load(id, "i-web1", "1h")
	if len(c.Calls) != n {
		t.Error("asked again")
	}
	// Without the agent, and without one of the permissions.
	if l := r.load(id, "i-job", "1h"); strings.Join(l.Missing, ",") != "disk,memory" || len(l.Series) != 0 {
		t.Errorf("%+v", l)
	}
	r.mu.Lock()
	r.clock = r.clock.Add(time.Hour)
	r.mu.Unlock()
	c.Set(func(c *fakecloud.Cloud) { c.Fail["DescribeMetricList"] = "Forbidden.RAM" })
	l = r.load(id, "i-web1", "1h")
	if len(l.Problems) != 1 || !strings.Contains(l.Problems[0], "cms:QueryMetricList") || newest(l, "cpu", "") < 0 || len(l.Missing) != 0 {
		t.Errorf("%+v", l)
	}
	for _, bad := range []map[string]any{{"id": id, "server": "other", "span": "1h"}, {"id": id, "server": "i-web1", "span": "9y"}, {"id": "x", "server": "i-web1", "span": "1h"}} {
		if _, e := r.do("load", bad); e == "" {
			t.Error("accepted", bad)
		}
	}
}

func TestGoogleLoad(t *testing.T) {
	c := newCloud(t)
	r := newRig(t, c)
	id := r.must("account/save", map[string]any{"kind": "google", "secret": c.GoogleKey()})["id"].(string)
	r.settle(id)
	// An e2 server tells its memory without the agent: 1 GiB of 2.
	l := r.load(id, "111", "1h")
	inOrder(t, l)
	if newest(l, "memory", "") != 50 || strings.Join(l.Missing, ",") != "disk" || newest(l, "cpu", "") < 20 || newest(l, "in", "") < 100000 || len(l.Problems) != 0 {
		t.Fatalf("%+v", l)
	}
	c.Set(func(c *fakecloud.Cloud) { c.Agent = true })
	l = r.load(id, "111", "24h")
	if newest(l, "memory", "") != 37.5 || newest(l, "disk", "/dev/sda1") != 55 || newest(l, "disk", "/dev/loop0") != -1 || len(l.Missing) != 0 {
		t.Fatalf("%+v", l)
	}
	if diskSpace(l, "/dev/sda1") != [2]float64{55, 100} {
		t.Fatal(diskSpace(l, "/dev/sda1"))
	}
	if l := r.load(id, "222", "24h"); len(l.Series) != 0 {
		t.Errorf("%+v", l)
	}
	for reason, want := range map[string]string{"SERVICE_DISABLED": "没有启用 Cloud Monitoring API", "forbidden": "Monitoring Viewer"} {
		r.mu.Lock()
		r.clock = r.clock.Add(time.Hour)
		r.mu.Unlock()
		c.Set(func(c *fakecloud.Cloud) { c.Fail = map[string]string{"monitoring": reason} })
		if l := r.load(id, "111", "7d"); len(l.Problems) != 1 || !strings.Contains(l.Problems[0], want) || len(l.Series)+len(l.Missing) != 0 {
			t.Errorf("%+v", l)
		}
	}
}
