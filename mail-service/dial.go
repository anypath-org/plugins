package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
	"golang.org/x/net/http/httpproxy"
)

// roots are the trusted certificate authorities; nil for the system's.
var roots *x509.CertPool

const dialTimeout = 20 * time.Second

// takeProxy reads the proxy the host passed in the environment and clears
// it, so that an account may connect without it.
func takeProxy() *httpproxy.Config {
	c := httpproxy.FromEnvironment()
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"} {
		os.Unsetenv(k)
		os.Unsetenv(strings.ToLower(k))
	}
	return c
}

type network struct{ proxy *httpproxy.Config }

func (n network) proxied() bool { return n.proxy != nil && n.proxy.HTTPSProxy != "" }

// dial connects to host:port, through CONNECT of the HTTP proxy if one
// applies.
func (n network) dial(ctx context.Context, host string, port int, direct bool) (net.Conn, error) {
	address := net.JoinHostPort(host, strconv.Itoa(port))
	d := net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	var via *url.URL
	if n.proxied() && !direct {
		via, _ = n.proxy.ProxyFunc()(&url.URL{Scheme: "https", Host: address})
	}
	if via == nil {
		return d.DialContext(ctx, "tcp", address)
	}
	c, err := d.DialContext(ctx, "tcp", via.Host)
	if err != nil {
		return nil, fmt.Errorf("连不上代理：%w", err)
	}
	c.SetDeadline(time.Now().Add(dialTimeout))
	req := &http.Request{Method: "CONNECT", URL: &url.URL{Opaque: address}, Host: address, Header: http.Header{}}
	if u := via.User; u != nil {
		pass, _ := u.Password()
		req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(u.Username()+":"+pass)))
	}
	if err := req.Write(c); err != nil {
		c.Close()
		return nil, err
	}
	r := bufio.NewReader(c)
	resp, err := http.ReadResponse(r, req)
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("代理没有响应：%w", err)
	}
	if resp.StatusCode != 200 {
		c.Close()
		return nil, fmt.Errorf("代理不允许连接邮件服务器（%d），可以为这个账号选「不走代理」", resp.StatusCode)
	}
	c.SetDeadline(time.Time{})
	return &buffered{c, r}, nil
}

// buffered also returns what was read along with the proxy's answer.
type buffered struct {
	net.Conn
	r *bufio.Reader
}

func (b *buffered) Read(p []byte) (int, error) { return b.r.Read(p) }

// client is for the authorisation server.
func (n network) client(direct bool) *http.Client {
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, TLSHandshakeTimeout: dialTimeout}
	if n.proxied() && !direct {
		f := n.proxy.ProxyFunc()
		tr.Proxy = func(r *http.Request) (*url.URL, error) { return f(r.URL) }
	}
	return &http.Client{Transport: tr, Timeout: 30 * time.Second}
}

func (n network) secure(ctx context.Context, c net.Conn, host string) (net.Conn, error) {
	t := tls.Client(c, &tls.Config{ServerName: host, RootCAs: roots})
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	if err := t.HandshakeContext(ctx); err != nil {
		c.Close()
		return nil, err
	}
	return t, nil
}

// credential is a password, or an access token of Microsoft.
type credential struct {
	password string
	token    string
}

func (n network) imap(ctx context.Context, a Account, cr credential, h *imapclient.UnilateralDataHandler) (*imapclient.Client, error) {
	conn, err := n.dial(ctx, a.IMAP.Host, a.IMAP.Port, a.Direct)
	if err != nil {
		return nil, err
	}
	o := &imapclient.Options{UnilateralDataHandler: h}
	var c *imapclient.Client
	if a.IMAP.StartTLS {
		o.TLSConfig = &tls.Config{ServerName: a.IMAP.Host, RootCAs: roots}
		if c, err = imapclient.NewStartTLS(conn, o); err != nil {
			conn.Close()
			return nil, err
		}
	} else {
		if conn, err = n.secure(ctx, conn, a.IMAP.Host); err != nil {
			return nil, err
		}
		c = imapclient.New(conn, o)
	}
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	if cr.token != "" {
		err = c.Authenticate(&xoauth2{a.User, cr.token})
	} else {
		err = c.Login(a.User, cr.password).Wait()
	}
	if err != nil {
		c.Close()
		var no *imap.Error
		if errors.As(err, &no) {
			return nil, &authError{text: no.Text}
		}
		return nil, err
	}
	// 163 and 126 answer nothing but "Unsafe Login" to clients that do not
	// introduce themselves.
	if c.Caps().Has(imap.CapID) || a.Provider == "163" || a.Provider == "126" {
		c.ID(&imap.IDData{Name: "AnyPath", Version: "1.0", Vendor: "AnyPath"}).Wait()
	}
	return c, nil
}

func (n network) smtp(ctx context.Context, a Account, cr credential) (*smtp.Client, error) {
	conn, err := n.dial(ctx, a.SMTP.Host, a.SMTP.Port, a.Direct)
	if err != nil {
		return nil, err
	}
	var c *smtp.Client
	if a.SMTP.StartTLS {
		conn.SetDeadline(time.Now().Add(dialTimeout))
		if c, err = smtp.NewClientStartTLS(conn, &tls.Config{ServerName: a.SMTP.Host, RootCAs: roots}); err != nil {
			conn.Close()
			return nil, err
		}
		conn.SetDeadline(time.Time{})
	} else {
		if conn, err = n.secure(ctx, conn, a.SMTP.Host); err != nil {
			return nil, err
		}
		c = smtp.NewClient(conn)
	}
	c.CommandTimeout = time.Minute
	c.SubmissionTimeout = 5 * time.Minute
	switch {
	case cr.token != "":
		err = c.Auth(&xoauth2{a.User, cr.token})
	case c.SupportsAuth("PLAIN"):
		err = c.Auth(sasl.NewPlainClient("", a.User, cr.password))
	default:
		err = c.Auth(sasl.NewLoginClient(a.User, cr.password))
	}
	if err != nil {
		c.Close()
		var no *smtp.SMTPError
		if errors.As(err, &no) {
			return nil, &authError{text: no.Message}
		}
		return nil, err
	}
	return c, nil
}

// xoauth2 is the SASL mechanism of Microsoft and Google.
type xoauth2 struct{ user, token string }

func (x *xoauth2) Start() (string, []byte, error) {
	return "XOAUTH2", []byte("user=" + x.user + "\x01auth=Bearer " + x.token + "\x01\x01"), nil
}

// Next answers the server's error report, after which it fails the command.
func (x *xoauth2) Next([]byte) ([]byte, error) { return []byte{}, nil }

// authError: text is the server's, hint tells what to do about it.
type authError struct{ text, hint string }

func (e *authError) Error() string {
	t := e.hint
	if t == "" {
		t = "邮箱拒绝登录，请检查地址和授权码（密码）"
	}
	if s := strings.TrimSpace(e.text); s != "" {
		t += "。服务器说明：" + clip(s, 200)
	}
	return t
}

// explain turns an error into something to show.
func explain(err error) error {
	var auth *authError
	var no *imap.Error
	var smtpErr *smtp.SMTPError
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var timeout net.Error
	var op *net.OpError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &auth):
		return auth
	case errors.As(err, &no):
		return errors.New("邮箱服务器拒绝了操作：" + clip(no.Text, 200))
	case errors.As(err, &smtpErr):
		return errors.New("发信服务器拒绝了操作：" + clip(smtpErr.Message, 200))
	case errors.As(err, &cert):
		return errors.New("服务器的安全证书无效，没有登录")
	case errors.As(err, &dns):
		return errors.New("找不到服务器 " + dns.Name + "，请检查地址和网络")
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return errors.New("连接邮件服务器超时，请检查网络")
	case errors.As(err, &op):
		return errors.New("连不上邮件服务器，请检查网络、地址和端口")
	case errors.Is(err, net.ErrClosed), strings.Contains(err.Error(), "EOF"), strings.Contains(err.Error(), "closed"):
		return errors.New("与邮件服务器的连接中断，请重试")
	}
	return err
}
