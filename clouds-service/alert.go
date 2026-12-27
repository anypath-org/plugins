package main

import (
	"fmt"
	"strings"
	"time"
)

// unusual: the least amount above the average that is worth telling.
var unusual = map[string]Money{"CNY": 20_000_000, "JPY": 400_000_000, "HKD": 20_000_000}

// alert tells about what this round read, never about old results.
func (c *cloud) alert(a Account, fresh map[string]bool, now time.Time) {
	set := c.s.store.Snapshot().Settings
	c.update(func(r *Result) {
		if fresh["balance"] && r.Balance != nil {
			low := a.Low > 0 && r.Balance.Amount < a.Low
			if low && r.Told["low"] == 0 {
				r.Told["low"] = now.UnixMilli()
				cur := r.Balance.Currency
				c.s.notify("low-"+a.ID, both("余额不足"), both("「%s」的余额是 %s，低于 %s。", a.Name, r.Balance.Amount.format(cur), a.Low.format(cur)))
			} else if !low {
				delete(r.Told, "low")
			}
		}
		if fresh["servers"] && set.Days > 0 {
			keep := map[string]bool{}
			var names []string
			var first int64
			for _, s := range r.Servers {
				left := time.UnixMilli(s.Expires).Sub(now)
				if s.Expires == 0 || left <= 0 || left > time.Duration(set.Days)*24*time.Hour {
					continue
				}
				// A renewed server has another date and so another key.
				soon := fmt.Sprintf("due/%s/%d", s.ID, s.Expires)
				final := soon + "/last"
				key := soon
				if left <= 24*time.Hour {
					key = final
				}
				if r.Told[key] == 0 {
					r.Told[key] = now.UnixMilli()
					names = append(names, s.Name)
					if first == 0 || s.Expires < first {
						first = s.Expires
					}
				}
				keep[soon], keep[final] = true, true
			}
			for k := range r.Told {
				if strings.HasPrefix(k, "due/") && !keep[k] {
					delete(r.Told, k)
				}
			}
			if len(names) > 0 {
				text := bilingual{"「" + names[0] + "」", "“" + names[0] + "”"}
				if len(names) > 1 {
					text = both("「%s」等 %d 台服务器", names[0], len(names))
				}
				c.s.notify("due-"+a.ID, both("服务器即将到期"), both("%s%s到期（%s）。", text, date(time.UnixMilli(first).Local(), " 15:04"), a.Name))
			}
		}
		if fresh["bills"] && set.Spike {
			today := now.In(a.zone())
			for back := 2; back >= 1; back-- {
				day := today.AddDate(0, 0, -back)
				for cur, products := range r.Days[day.Format(dayForm)].Costs {
					key := "day/" + day.Format(dayForm) + "/" + cur
					cost := r.Days[day.Format(dayForm)].Costs.total(cur)
					mean, ok := r.mean(day, cur)
					least := unusual[cur]
					if least == 0 {
						least = 3_000_000
					}
					if !ok || cost <= 2*mean || cost-mean < least || r.Told[key] != 0 {
						continue
					}
					r.Told[key] = now.UnixMilli()
					top := ""
					for name, m := range products {
						if top == "" || m > products[top] || m == products[top] && name < top {
							top = name
						}
					}
					c.s.notify("day-"+a.ID, both("单日花费异常"), both("「%s」%s花费 %s，前七天平均 %s，最多的是%s。", a.Name, date(day, ""), cost.format(cur), mean.format(cur), top))
				}
			}
			for k, t := range r.Told {
				if strings.HasPrefix(k, "day/") && now.UnixMilli()-t > (7*24*time.Hour).Milliseconds() {
					delete(r.Told, k)
				}
			}
		}
	})
}

// mean of the seven days before day. It needs data that reaches back that
// far; a day without data in between had no costs.
func (r *Result) mean(day time.Time, currency string) (Money, bool) {
	var sum Money
	known, from := false, day.AddDate(0, 0, -7).Format(dayForm)
	for k := range r.Days {
		known = known || k <= from
	}
	for i := 1; i <= 7; i++ {
		p := r.Days[day.AddDate(0, 0, -i).Format(dayForm)]
		sum += p.Costs.total(currency)
	}
	return sum / 7, known
}

func date(t time.Time, clock string) bilingual {
	return bilingual{t.Format("1月2日" + clock), t.Format("Jan 2" + clock)} // 原文
}
