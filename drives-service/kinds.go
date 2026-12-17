package main

import (
	"errors"
	"net/url"
	"strconv"
	"strings"
)

// field is one option a user fills in. Only these options are accepted:
// rclone has others that run commands or open local sockets.
type field struct {
	key      string
	label    string
	secret   bool // never returned to the view; empty keeps the saved one
	obscure  bool // rclone expects its reversible encoding
	required bool
}

type kind struct {
	label  string
	fields []field
	// fixed options, not shown to the user.
	fixed map[string]string
	// container: without a starting folder the top level lists buckets or
	// shares, which cannot be changed like folders.
	container bool
	check     func(map[string]string) error
	// address is where requests go, to decide about the proxy; "" never
	// uses one.
	address func(map[string]string) string
}

var kinds = map[string]kind{
	"pikpak": {
		label:   "PikPak",
		fields:  []field{{key: "user", label: "账号", required: true}, {key: "pass", label: "密码", secret: true, obscure: true, required: true}},
		address: func(map[string]string) string { return "https://api-drive.mypikpak.com" },
	},
	"s3": {
		label: "S3",
		fields: []field{
			{key: "provider", label: "服务商", required: true},
			{key: "endpoint", label: "服务地址"},
			{key: "region", label: "地域"},
			{key: "access_key_id", label: "Access Key ID", required: true},
			{key: "secret_access_key", label: "Secret Access Key", secret: true, required: true},
		},
		// Keys limited to one bucket may not look at or create buckets.
		fixed:     map[string]string{"no_check_bucket": "true", "directory_markers": "true"},
		container: true,
		check: func(o map[string]string) error {
			if o["endpoint"] == "" {
				if o["provider"] != "AWS" {
					return errors.New("请填写服务地址")
				}
				return nil
			}
			if !strings.Contains(o["endpoint"], "://") {
				o["endpoint"] = "https://" + o["endpoint"]
			}
			return checkURL(o["endpoint"])
		},
		address: func(o map[string]string) string {
			if o["endpoint"] == "" {
				return "https://s3.amazonaws.com"
			}
			return o["endpoint"]
		},
	},
	"smb": {
		label: "SMB",
		fields: []field{
			{key: "host", label: "服务器地址", required: true},
			{key: "port", label: "端口"},
			{key: "user", label: "用户名"},
			{key: "pass", label: "密码", secret: true, obscure: true},
			{key: "domain", label: "域"},
		},
		container: true,
		check: func(o map[string]string) error {
			o["host"] = strings.Trim(strings.TrimPrefix(o["host"], "smb:"), `/\`)
			if strings.ContainsAny(o["host"], `/\ `) {
				return errors.New("服务器地址只填主机名或 IP，共享名填在起始目录")
			}
			if o["port"] != "" {
				if n, err := strconv.Atoi(o["port"]); err != nil || n < 1 || n > 65535 {
					return errors.New("端口无效")
				}
			}
			if o["user"] == "" {
				o["user"] = "guest" // else rclone takes the system user
			}
			return nil
		},
		address: func(map[string]string) string { return "" },
	},
	"webdav": {
		label: "WebDAV",
		fields: []field{
			{key: "url", label: "地址", required: true},
			{key: "vendor", label: "服务类型"},
			{key: "user", label: "用户名"},
			{key: "pass", label: "密码", secret: true, obscure: true},
		},
		check: func(o map[string]string) error {
			if o["vendor"] == "" {
				o["vendor"] = "other"
			}
			return checkURL(o["url"])
		},
		address: func(o map[string]string) string { return o["url"] },
	},
}

func checkURL(s string) error {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("地址无效：应以 http:// 或 https:// 开头")
	}
	if u.User != nil {
		return errors.New("不要把账号写在地址里，请填在用户名和密码中")
	}
	return nil
}

// cleanRoot normalises the starting folder.
func cleanRoot(s string) (string, error) {
	out := []string{}
	for _, seg := range strings.Split(strings.ReplaceAll(s, `\`, "/"), "/") {
		switch seg {
		case "":
		case ".", "..":
			return "", errors.New("起始目录无效")
		default:
			out = append(out, seg)
		}
	}
	return strings.Join(out, "/"), nil
}
