package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"
)

// peer reaches the files service of the source device through the device
// program's outbound entry (ANYPATH_PEERS).
type peer struct {
	base   string // ANYPATH_PEERS
	token  string
	device string
	share  string
	client *http.Client
}

func newPeer(base, token string, t SyncTask) *peer {
	return &peer{base: strings.TrimSuffix(base, "/"), token: token, device: t.Device, share: t.Share,
		client: &http.Client{Transport: &http.Transport{
			Proxy:                 nil,
			ResponseHeaderTimeout: 45 * time.Second, // above the 25-second watch
			IdleConnTimeout:       90 * time.Second,
		}}}
}

// peerError is an answer other than success. Offline covers everything
// that means "try again later": the device or this device program is not
// reachable.
type peerError struct {
	Code    int
	Message string
}

func (e *peerError) Error() string { return e.Message }

func (e *peerError) offline() bool {
	return e.Code == 0 || e.Code == 401 || e.Code == 408 || e.Code == 429 || e.Code >= 500
}

var errOldSource = &peerError{Code: 501, Message: "对方的「文件」版本过旧，请在对方设备上更新 AnyPath 的「文件」"}

func isOffline(err error) bool {
	var p *peerError
	return errors.As(err, &p) && p.offline() && p != errOldSource
}

func isMissing(err error) bool {
	var p *peerError
	return errors.As(err, &p) && p.Code == 404
}

func (p *peer) url(rel, query string) string {
	segs := []string{url.PathEscape(p.share)}
	if rel != "" {
		for _, s := range strings.Split(rel, "/") {
			segs = append(segs, url.PathEscape(s))
		}
	}
	u := p.base + "/d/" + p.device + "/files/v1/" + strings.Join(segs, "/")
	if query != "" {
		u += "?" + query
	}
	return u
}

func (p *peer) do(ctx context.Context, method, u string, header http.Header) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, u, nil)
	if err != nil {
		return nil, err
	}
	for k, v := range header {
		req.Header[k] = v
	}
	req.Header.Set("X-AnyPath-Token", p.token)
	resp, err := p.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &peerError{Message: "连不上本机的设备程序"}
	}
	if resp.StatusCode >= 300 {
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		var e struct{ Error string }
		json.Unmarshal(b, &e)
		if e.Error == "" {
			e.Error = strings.TrimSpace(string(b))
		}
		if e.Error == "" {
			e.Error = resp.Status
		}
		return nil, &peerError{Code: resp.StatusCode, Message: e.Error}
	}
	return resp, nil
}

// tree lists everything at rel (a folder, or a file whose entry has path "").
func (p *peer) tree(ctx context.Context, rel string) ([]treeEntry, error) {
	resp, err := p.do(ctx, "GET", p.url(rel, "tree"), nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	in := bufio.NewReaderSize(resp.Body, 64<<10)
	if b, err := in.Peek(1); err == nil && b[0] == '[' {
		return nil, errOldSource // a listing: the source does not know ?tree
	}
	var out []treeEntry
	for {
		line, err := in.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			var e struct {
				treeEntry
				End bool `json:"end"`
			}
			if json.Unmarshal(line, &e) != nil {
				return nil, &peerError{Code: 502, Message: "对方的回应无效"}
			}
			if e.End {
				return out, nil
			}
			if e.Path != "" && (strings.HasPrefix(e.Path, "/") || path.Clean(e.Path) != e.Path || strings.HasPrefix(e.Path, "../")) {
				return nil, &peerError{Code: 502, Message: "对方的回应无效"}
			}
			out = append(out, e.treeEntry)
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, &peerError{Message: "目录读到一半连接断了"}
		}
	}
}

type watchReply struct {
	Cursor string   `json:"cursor"`
	Paths  []string `json:"paths"`
	Reset  bool     `json:"reset"`
	Poll   int      `json:"poll"`
	Reason string   `json:"reason"`
}

func (p *peer) watch(ctx context.Context, rel, cursor string) (watchReply, error) {
	var a watchReply
	ctx, cancel := context.WithTimeout(ctx, watchWait+20*time.Second)
	defer cancel()
	resp, err := p.do(ctx, "GET", p.url(rel, "watch="+url.QueryEscape(cursor)), nil)
	if err != nil {
		return a, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return a, &peerError{Message: "连接断了"}
	}
	if bytes.HasPrefix(bytes.TrimSpace(b), []byte("[")) {
		return a, errOldSource
	}
	if json.Unmarshal(b, &a) != nil || a.Cursor == "" {
		return a, &peerError{Code: 502, Message: "对方的回应无效"}
	}
	return a, nil
}

// shares lists the names the source shares.
func (p *peer) shares(ctx context.Context) ([]string, error) {
	resp, err := p.do(ctx, "GET", p.base+"/d/"+p.device+"/files/v1/", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var list []struct{ Name string }
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		return nil, &peerError{Code: 502, Message: "对方的回应无效"}
	}
	var out []string
	for _, s := range list {
		out = append(out, s.Name)
	}
	return out, nil
}

var errChanged = errors.New("对方的文件在下载期间变了，稍后重新下载")

// fetch downloads rel into part, going on from what part already holds.
// got reports the bytes in part as they grow.
func (p *peer) fetch(ctx context.Context, rel, part string, size, mod int64, got func(int64)) error {
	have := int64(0)
	if fi, err := os.Stat(part); err == nil {
		have = fi.Size()
	}
	if have > size {
		os.Remove(part)
		have = 0
	}
	h := http.Header{}
	if have > 0 {
		h.Set("Range", fmt.Sprintf("bytes=%d-", have))
		h.Set("If-Range", time.UnixMilli(mod).UTC().Format(http.TimeFormat))
	}
	resp, err := p.do(ctx, "GET", p.url(rel, ""), h)
	if e := (*peerError)(nil); errors.As(err, &e) && e.Code == 416 && have == size {
		return nil
	}
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	flag := os.O_CREATE | os.O_WRONLY
	if resp.StatusCode == 206 {
		var start int64
		if _, err := fmt.Sscanf(resp.Header.Get("Content-Range"), "bytes %d-", &start); err != nil || start != have {
			return &peerError{Code: 502, Message: "对方的回应无效"}
		}
		flag |= os.O_APPEND
	} else {
		flag |= os.O_TRUNC
		have = 0
	}
	f, err := os.OpenFile(part, flag, 0o600)
	if err != nil {
		return &localError{err}
	}
	got(have)
	buf := make([]byte, 256<<10)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if have+int64(n) > size {
				f.Close()
				os.Remove(part)
				return errChanged
			}
			if _, err := f.Write(buf[:n]); err != nil {
				f.Close()
				return &localError{err}
			}
			have += int64(n)
			got(have)
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return &peerError{Message: "下载中断，稍后从断点继续"}
		}
	}
	if err := f.Close(); err != nil {
		return &localError{err}
	}
	if have != size {
		return errChanged
	}
	return nil
}

// localError is a failure on this computer (disk, permissions).
type localError struct{ err error }

func (e *localError) Error() string { return "本机：" + e.err.Error() }
func (e *localError) Unwrap() error { return e.err }
