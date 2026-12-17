package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "github.com/rclone/rclone/backend/local"
	_ "github.com/rclone/rclone/backend/pikpak"
	_ "github.com/rclone/rclone/backend/s3"
	_ "github.com/rclone/rclone/backend/smb"
	_ "github.com/rclone/rclone/backend/webdav"
	"github.com/rclone/rclone/fs"
	"github.com/rclone/rclone/fs/config"
	"github.com/rclone/rclone/fs/config/obscure"
	"golang.org/x/net/http/httpproxy"
)

const (
	tryLimit  = 60 * time.Second // the host allows a local call 2 minutes
	dirsFresh = time.Minute
)

// Drives holds the open connections.
type Drives struct {
	store    *Store
	proxied  bool
	proxyFor func(*url.URL) (*url.URL, error)
	// replaced is told when a changed account got a new ID; moved if it may
	// show other files than before.
	replaced func(old, id string, moved bool)

	mu   sync.Mutex
	open map[string]*conn
}

type conn struct {
	ready chan struct{}
	f     fs.Fs
	err   error
	mu    sync.Mutex
	fresh time.Time // when the backend last dropped its folder cache
}

// takeProxy reads the proxy the host passed in the environment and clears
// it, so that a drive without a proxy of its own connects directly.
func takeProxy() *httpproxy.Config {
	c := httpproxy.FromEnvironment()
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"} {
		os.Unsetenv(k)
		os.Unsetenv(strings.ToLower(k))
	}
	return c
}

// NewDrives makes rclone use store instead of the user's own rclone
// configuration, which is neither read nor written.
func NewDrives(store *Store, proxy *httpproxy.Config) (*Drives, error) {
	d := &Drives{store: store, proxied: proxy.HTTPProxy != "" || proxy.HTTPSProxy != "", proxyFor: proxy.ProxyFunc(), open: map[string]*conn{}}
	store.proxy = d.proxy
	if err := config.SetConfigPath(filepath.Join(store.data, "rclone.conf")); err != nil {
		return nil, err
	}
	config.SetData(store)
	ci := fs.GetConfig(context.Background())
	ci.LogLevel = fs.LogLevelCritical // messages may name files and servers
	ci.LowLevelRetries = 3
	ci.ConnectTimeout = fs.Duration(15 * time.Second)
	ci.UseServerModTime = true // else S3 asks for every file in a listing
	return d, nil
}

// proxy returns the proxy address for a drive, "" for a direct connection.
func (d *Drives) proxy(dr Drive, options map[string]string) string {
	k, ok := kinds[dr.Type]
	if !ok || dr.Direct {
		return ""
	}
	u, err := url.Parse(k.address(options))
	if err != nil || u.Host == "" {
		return ""
	}
	p, err := d.proxyFor(u)
	if err != nil || p == nil {
		return ""
	}
	return p.String()
}

// Fs returns the connection of a drive, opening it when needed.
func (d *Drives) Fs(ctx context.Context, id string) (fs.Fs, error) {
	d.mu.Lock()
	c, ok := d.open[id]
	if !ok {
		c = &conn{ready: make(chan struct{}), fresh: time.Now()}
		d.open[id] = c
		go func() {
			// The backend keeps this context for later token refreshes, so
			// it must outlive the request.
			c.f, c.err = d.connect(context.Background(), id)
			if c.err != nil {
				d.mu.Lock()
				if d.open[id] == c {
					delete(d.open, id)
				}
				d.mu.Unlock()
			}
			close(c.ready)
		}()
	}
	d.mu.Unlock()
	select {
	case <-c.ready:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if c.err != nil {
		return nil, c.err
	}
	// PikPak remembers folder IDs; folders changed elsewhere would be missed.
	c.mu.Lock()
	if time.Since(c.fresh) > dirsFresh {
		c.fresh = time.Now()
		if flush := c.f.Features().DirCacheFlush; flush != nil {
			flush()
		}
	}
	c.mu.Unlock()
	return c.f, nil
}

func (d *Drives) connect(ctx context.Context, id string) (fs.Fs, error) {
	dr, o, err := d.store.Options(id)
	if err != nil {
		return nil, err
	}
	if dr.Type == "pikpak" && o["token"] == "" {
		if err := d.login(ctx, dr, o); err != nil {
			return nil, err
		}
	}
	f, err := fs.NewFs(ctx, id+":"+o[rootKey])
	if errors.Is(err, fs.ErrorIsFile) {
		return nil, errors.New("起始目录是一个文件")
	}
	return f, err
}

// login runs the backend's own sign-in, which stores a token.
func (d *Drives) login(ctx context.Context, dr Drive, o map[string]string) error {
	ri, err := fs.Find(dr.Type)
	if err != nil {
		return err
	}
	ctx, ci := fs.AddConfig(ctx)
	ci.HTTPProxy = d.proxy(dr, o)
	ci.AutoConfirm = true
	return config.PostConfig(ctx, dr.ID, fs.ConfigMap(ri.Prefix, ri.Options, dr.ID, nil), ri)
}

// Close forgets the connection of a drive.
func (d *Drives) Close(id string) {
	d.mu.Lock()
	c := d.open[id]
	delete(d.open, id)
	d.mu.Unlock()
	if c == nil {
		return
	}
	go func() {
		<-c.ready
		if c.f != nil {
			if stop := c.f.Features().Shutdown; stop != nil {
				stop(context.Background())
			}
		}
	}()
}

// request is what the local view or a command sends to add or change a
// drive.
type request struct {
	Name    string            `json:"name"`
	Type    string            `json:"type"`
	Mode    string            `json:"mode"`
	Direct  bool              `json:"direct"`
	Root    string            `json:"root"`
	Options map[string]string `json:"options"`
}

// Put verifies an account by listing its starting folder and only then
// saves it. old is the ID of the drive it replaces, "" for a new one.
func (d *Drives) Put(ctx context.Context, old string, r request) error {
	k, ok := kinds[r.Type]
	if !ok {
		return errors.New("不支持的网盘类型")
	}
	r.Name = strings.TrimSpace(r.Name)
	if r.Mode == "" {
		r.Mode = "ro"
	}
	if r.Mode != "ro" && r.Mode != "rw" {
		return errors.New("读写方式只能是只读或读写")
	}
	if err := d.store.Available(r.Name, old); err != nil {
		return err
	}
	saved := map[string]string{}
	if old != "" {
		was, o, err := d.store.Options(old)
		if err != nil {
			return err
		}
		if was.Type != r.Type {
			return errors.New("不能更改网盘类型，请另外添加")
		}
		saved = o
	}
	o := map[string]string{}
	for key, v := range k.fixed {
		o[key] = v
	}
	same := true // the same account: sign-in data stays valid
	for _, f := range k.fields {
		v := r.Options[f.key]
		if !f.secret {
			v = strings.TrimSpace(v)
		}
		switch {
		case f.secret && v == "":
			v = saved[f.key]
		case f.obscure:
			same = false
			var err error
			if v, err = obscure.Obscure(v); err != nil {
				return err
			}
		case v != saved[f.key]:
			same = false
		}
		if v == "" {
			if f.required {
				return errors.New("请填写" + f.label)
			}
			continue
		}
		o[f.key] = v
	}
	if k.check != nil {
		if err := k.check(o); err != nil {
			return err
		}
	}
	if same {
		for _, key := range []string{"token", "captcha_token", "device_id"} {
			if v := saved[key]; v != "" {
				o[key] = v
			}
		}
	}
	root, err := cleanRoot(r.Root)
	if err != nil {
		return err
	}
	if root != "" {
		o[rootKey] = root
	}
	dr := d.store.Try(Drive{Name: r.Name, Type: r.Type, Mode: r.Mode, Direct: r.Direct}, o)
	defer d.store.Drop(dr.ID)
	ctx, cancel := context.WithTimeout(ctx, tryLimit)
	defer cancel()
	f, err := d.Fs(ctx, dr.ID)
	if err == nil {
		_, err = f.List(ctx, "")
	}
	if err == nil {
		err = d.store.Keep(dr.ID, old)
	} else {
		err = &driveError{err}
	}
	if err != nil {
		d.Close(dr.ID)
		return err
	}
	if old != "" {
		moved := root != saved[rootKey]
		for _, f := range k.fields {
			moved = moved || !f.secret && o[f.key] != saved[f.key]
		}
		if d.replaced != nil {
			d.replaced(old, dr.ID, moved)
		}
		d.Close(old)
	}
	return nil
}

// driveError is an answer or a failure of the drive itself.
type driveError struct{ err error }

func (e *driveError) Unwrap() error { return e.err }
func (e *driveError) Error() string { return explain(e.err) + "（" + e.err.Error() + "）" }

// explain puts an error in words that name neither server nor account:
// other devices see them too.
func explain(err error) string {
	text := strings.ToLower(err.Error())
	has := func(parts ...string) bool {
		for _, p := range parts {
			if strings.Contains(text, p) {
				return true
			}
		}
		return false
	}
	var netErr net.Error
	var urlErr *url.Error
	var opErr *net.OpError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "网盘响应太慢，请稍后重试"
	case errors.Is(err, fs.ErrorDirNotFound), errors.Is(err, fs.ErrorObjectNotFound):
		return "文件或文件夹不存在"
	case has("proxyconnect", "socks connect"):
		return "无法连接代理"
	case has("invalid_grant", "invalid_account", "unauthenticated", "unauthorized", "couldn't fetch token", "empty token",
		"invalidaccesskeyid", "signaturedoesnotmatch", "logon", "bad username"):
		return "网盘登录失败，请在添加网盘的电脑上检查账号"
	case has("captcha"):
		return "网盘要求人机验证，请先在官方应用或网页登录一次再试"
	case has("accessdenied", "access denied", "permission denied", "forbidden"):
		return "网盘拒绝了此操作，账号可能没有权限"
	case has("no space", "quota", "insufficient storage", "space_not_enough"):
		return "空间不足"
	case errors.As(err, &opErr), errors.As(err, &urlErr), errors.As(err, &netErr), has("connection refused", "no such host"):
		return "无法连接网盘"
	}
	return "网盘返回错误，详情见添加网盘的电脑"
}

// status is the answer to a device for an error of a drive. 424 rather
// than a 5xx: the view takes those for an offline device or tries again.
func status(err error) int {
	if errors.Is(err, fs.ErrorDirNotFound) || errors.Is(err, fs.ErrorObjectNotFound) {
		return http.StatusNotFound
	}
	return http.StatusFailedDependency
}
