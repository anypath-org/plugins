//go:build fake

package main

import (
	"crypto/x509"
	"os"
	"time"
)

// For the browser tests only (../mail/local.test.mjs): the mail service of
// fakemail, and a browser that writes down what it is asked to open.
func init() {
	pem, err := os.ReadFile(os.Getenv("FAKE_CA"))
	if err != nil {
		panic(err)
	}
	roots = x509.NewCertPool()
	roots.AppendCertsFromPEM(pem)
	microsoftBase, microsoftID = os.Getenv("FAKE_MICROSOFT"), "fake-client"
	for i := range providers {
		if providers[i].ID == microsoft {
			providers[i].Domains = append(providers[i].Domains, "example.com") // else sent through Microsoft for organisations
			providers[i].IMAP = Server{"localhost", atoi(os.Getenv("FAKE_IMAP")), false}
			providers[i].SMTP = Server{"localhost", atoi(os.Getenv("FAKE_SUBMIT")), true}
		}
	}
	browse = func(address string) error {
		f, err := os.OpenFile(os.Getenv("FAKE_BROWSER"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = f.WriteString(address + "\n")
		return err
	}
	settle = []time.Duration{50 * time.Millisecond}
	gather = 200 * time.Millisecond
}

func atoi(s string) (n int) {
	for _, c := range s {
		n = n*10 + int(c-'0')
	}
	return
}
