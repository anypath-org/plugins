package main

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"
	"time"

	"github.com/rclone/rclone/fs"
	"github.com/rclone/rclone/fs/hash"
)

// retryWait is multiplied with the number of failures in a row.
var retryWait = 2 * time.Second

// localError is a failure of this computer rather than of the drive.
type localError struct{ err error }

func (e *localError) Error() string { return localText(e.err) + "（" + e.err.Error() + "）" }
func (e *localError) Unwrap() error { return e.err }

func localText(err error) string {
	text := strings.ToLower(err.Error())
	switch {
	case strings.Contains(text, "no space"), strings.Contains(text, "not enough space"), strings.Contains(text, "disk quota"):
		return "电脑磁盘空间不足"
	case errors.Is(err, os.ErrPermission):
		return "没有权限写入本地文件夹，或文件正被其他程序使用"
	case strings.Contains(text, "name too long"):
		return "文件名太长，无法保存到本地"
	}
	return "无法写入本地文件"
}

// reason is an error as the settings page shows it.
func reason(err error) string {
	var here *localError
	var plain *plainError
	switch {
	case errors.As(err, &here):
		return here.Error()
	case errors.As(err, &plain):
		return plain.text
	}
	return (&driveError{err}).Error()
}

// plainError is already in words.
type plainError struct{ text string }

func (e *plainError) Error() string { return e.text }

func plain(text string) error { return &plainError{text} }

var (
	errLength  = plain("收到的内容与文件大小不符，稍后重新下载")
	errContent = plain("内容校验不符，稍后重新下载")
)

// fetch downloads o into part, going on from what is already there. count
// is told the bytes that are complete. The result has the right length and,
// if the drive knows it, the right MD5, which is returned.
func fetch(ctx context.Context, o fs.Object, part string, count func(int64)) (string, error) {
	size := o.Size()
	have := int64(0)
	if fi, err := os.Stat(part); err == nil {
		have = fi.Size()
	}
	count(min(have, size))
	for failed := 0; have < size; {
		n, err := pull(ctx, o, part, have, size, count)
		have += n
		if have > size {
			break
		}
		var here *localError
		if ctx.Err() != nil {
			return "", ctx.Err()
		} else if errors.Is(err, fs.ErrorRangeIgnored) && have > 0 {
			// This server cannot go on in the middle: from the beginning.
			if err := os.Remove(part); err != nil {
				return "", &localError{err}
			}
			have = 0
			count(0)
			if failed++; failed > 3 {
				return "", err
			}
			continue
		} else if errors.As(err, &here) {
			return "", err
		} else if err == nil && have < size {
			err = io.ErrUnexpectedEOF
		}
		if err == nil {
			break
		}
		if n > 0 {
			failed = 0
		}
		if failed++; failed > 3 {
			return "", err
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(time.Duration(failed) * retryWait):
		}
	}
	if size == 0 {
		if err := os.WriteFile(part, nil, 0644); err != nil {
			return "", &localError{err}
		}
	}
	if have > size {
		// Not the file that was listed, or not from where it was asked.
		os.Remove(part)
		return "", errLength
	}
	want := md5Of(ctx, o)
	if want == "" {
		return "", nil
	}
	got, err := md5File(part)
	if err != nil {
		return "", &localError{err}
	}
	if got != want {
		os.Remove(part)
		return "", errContent
	}
	return want, nil
}

// pull appends the rest of o to part.
func pull(ctx context.Context, o fs.Object, part string, have, size int64, count func(int64)) (int64, error) {
	var options []fs.OpenOption
	if have > 0 {
		options = append(options, &fs.RangeOption{Start: have, End: -1})
	}
	in, err := o.Open(ctx, options...)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	out, err := os.OpenFile(part, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return 0, &localError{err}
	}
	w := &counter{out: out, have: have, count: count, ctx: ctx}
	// One byte more shows that the answer was longer than it should be.
	n, err := io.CopyBuffer(w, io.LimitReader(in, size-have+1), make([]byte, 256<<10))
	if e := out.Close(); e != nil && err == nil {
		err = &localError{e}
	}
	return n, err
}

type counter struct {
	out   io.Writer
	have  int64
	count func(int64)
	ctx   context.Context
}

func (c *counter) Write(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := c.out.Write(p)
	c.have += int64(n)
	c.count(c.have)
	if err != nil {
		err = &localError{err}
	}
	return n, err
}

// md5Of is the MD5 the drive has for a file, "" if it has none.
func md5Of(ctx context.Context, o fs.Object) string {
	if o == nil || !o.Fs().Hashes().Contains(hash.MD5) {
		return ""
	}
	sum, err := o.Hash(ctx, hash.MD5)
	if err != nil {
		return ""
	}
	return strings.ToLower(sum)
}

func md5File(file string) (string, error) {
	in, err := os.Open(file)
	if err != nil {
		return "", err
	}
	defer in.Close()
	h := md5.New()
	if _, err := io.Copy(h, in); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
