package main

import (
	"regexp"
	"strings"
	"time"
)

const (
	Free     = "free"
	Taken    = "taken"
	Reserved = "reserved"
	Unknown  = "unknown"
)

// Result of one lookup. The days are those of the registry (WHOIS) or of
// this computer's time zone (RDAP).
type Result struct {
	Status    string   `json:"status"`
	Registrar string   `json:"registrar,omitempty"`
	Created   string   `json:"created,omitempty"`
	Expires   string   `json:"expires,omitempty"`
	States    []string `json:"states,omitempty"`
	Error     string   `json:"error,omitempty"`
	At        int64    `json:"at"`
}

var (
	// Only these words mean that nobody owns the domain. Each stands at the
	// start of a line, so that terms of use and addresses do not count.
	freeLine = regexp.MustCompile(`(?im)^[ \t]*(` + strings.Join([]string{
		`no matching record`, `no match\b`, `not found\b`, `no found\b`, `no data found`, `no entries found`, `nothing found`, `no object found`,
		`domain not found`, `the queried object does not exist`, `the domain has not been registered`, `the requested domain was not found`,
		`the domain \S+ was not found`, `domain \S+ (is )?(not found|available)`, `\S+ is available for`, `status:[ \t]*(free|available)\b`,
	}, "|") + `)`)
	reservedLine = regexp.MustCompile(`(?im)^[ \t]*(the domain name you apply can not be registered online|.{0,60}\breserved (name|domain|by the registry)|status:[ \t]*(reserved|not allowed|invalid)\b)`)
	limitLine    = regexp.MustCompile(`(?i)(quota|rate.?limit|limit) exceeded|too many (requests|queries)|exceeded the|try again later|access denied|blacklisted for`)
	takenLine    = regexp.MustCompile(`(?im)^[ \t]*(\[(domain name|name server|registrant)\]|(domain|domain name|name ?servers?|nserver|registrar|sponsoring registrar|registrant|creation date|registry expiry date|registration time|status|domain status)[ \t]*:)`)
	firmLine     = regexp.MustCompile(`(?im)^[ \t]*(\[(name server|registrant)\]|(name ?servers?|nserver|registrar|sponsoring registrar|registrant|creation date|registry expiry date|registration time)[ \t]*:|status:[ \t]*(ok|active|connect|registered)\b|domain status:)`)

	field = regexp.MustCompile(`^[ \t]*\[?([^:\]]{2,60}?)\]?[ \t]*(?:\.*:|\][ \t])[ \t]*(.*)$`)
	ymd   = regexp.MustCompile(`\b(\d{4})[-/.] ?(\d{1,2})[-/.] ?(\d{1,2})(?:\D|$)`)
	dmy   = regexp.MustCompile(`\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b`)
	named = regexp.MustCompile(`(?i)\b(\d{1,2})[- ](jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[- ](\d{4})\b`)
)

func day(text string) string {
	valid := func(y, m, d string) string {
		if t, err := time.Parse("2006-1-2", y+"-"+strings.TrimPrefix(m, "0")+"-"+strings.TrimPrefix(d, "0")); err == nil && t.Year() > 1980 && t.Year() < 2200 {
			return t.Format(time.DateOnly)
		}
		return ""
	}
	if m := ymd.FindStringSubmatch(text); m != nil {
		return valid(m[1], m[2], m[3])
	}
	if m := dmy.FindStringSubmatch(text); m != nil {
		return valid(m[3], m[2], m[1])
	}
	if m := named.FindStringSubmatch(text); m != nil {
		if t, err := time.Parse("2 Jan 2006", m[1]+" "+strings.ToUpper(m[2][:1])+strings.ToLower(m[2][1:3])+" "+m[3]); err == nil {
			return t.Format(time.DateOnly)
		}
	}
	return ""
}

var (
	registrarKeys = []string{"registrar", "sponsoring registrar", "registrar name"}
	createdKeys   = []string{"registration time", "creation date", "created", "created on", "registered on", "domain name commencement date", "登録年月日", "registered date", "record created on"}                   // 原文
	expiresKeys   = []string{"expiration time", "registry expiry date", "expiry date", "expiration date", "expire date", "expires", "expires on", "paid-till", "有効期限", "registrar registration expiration date"} // 原文
	statusKeys    = []string{"domain status"}
	recordExpires = regexp.MustCompile(`(?im)^[ \t]*record (created|expires) on[ \t]+(.+)$`)
)

func in(list []string, key string) bool {
	for _, k := range list {
		if k == key {
			return true
		}
	}
	return false
}

// parseWhois reads the answer of a registry. What is not clearly one thing
// or the other is unknown: "free" must never be a guess.
func parseWhois(text string) Result {
	lines := []string{}
	for _, l := range strings.Split(strings.ReplaceAll(text, "\r", ""), "\n") {
		if t := strings.TrimSpace(l); t != "" && !strings.HasPrefix(t, "%") {
			lines = append(lines, l)
		}
	}
	body := strings.Join(lines, "\n")
	switch {
	case body == "":
		return Result{Status: Unknown, Error: "注册局没有回答"}
	case reservedLine.MatchString(body):
		return Result{Status: Reserved}
	case freeLine.MatchString(body):
		if firmLine.MatchString(body) {
			return Result{Status: Unknown, Error: "注册局的回答认不出"}
		}
		return Result{Status: Free}
	case limitLine.MatchString(body) && !firmLine.MatchString(body):
		return Result{Status: Unknown, Error: "查询太频繁，请稍后再试"}
	case !takenLine.MatchString(body):
		return Result{Status: Unknown, Error: "注册局的回答认不出"}
	}
	r := Result{Status: Taken}
	section := ""
	for _, l := range lines {
		m := field.FindStringSubmatch(l)
		// "Registrar:" with the value, or "Name:" and the value, below it.
		if section == "registrar" && r.Registrar == "" && strings.TrimLeft(l, " \t") != l {
			if section = ""; m != nil && strings.EqualFold(m[1], "name") {
				r.Registrar = strings.TrimSpace(m[2])
			} else {
				r.Registrar, _, _ = strings.Cut(strings.TrimSpace(l), " (http")
			}
			continue
		}
		section = ""
		if m == nil {
			continue
		}
		key, value := strings.ToLower(strings.TrimSpace(m[1])), strings.TrimSpace(m[2])
		if value == "" {
			section = key
			continue
		}
		switch {
		case in(registrarKeys, key) && r.Registrar == "":
			r.Registrar = value
		case in(createdKeys, key) && r.Created == "":
			r.Created = day(value)
		case in(expiresKeys, key) && r.Expires == "":
			r.Expires = day(value)
		case in(statusKeys, key):
			for _, s := range strings.Split(value, ",") {
				if s, _, _ = strings.Cut(strings.TrimSpace(s), " "); s != "" {
					r.States = append(r.States, s)
				}
			}
		}
	}
	for _, m := range recordExpires.FindAllStringSubmatch(body, -1) {
		if strings.EqualFold(m[1], "expires") && r.Expires == "" {
			r.Expires = day(m[2])
		} else if strings.EqualFold(m[1], "created") && r.Created == "" {
			r.Created = day(m[2])
		}
	}
	r.Registrar = clip(r.Registrar, 100)
	return r
}
