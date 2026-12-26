//go:build fake

package main

import (
	"net/http"
	"os"
	"time"

	"anypath.org/plugins/clouds-service/fakecloud"
)

// For the browser tests only (../clouds/local.test.mjs): all addresses lead
// to the clouds of fakecloud.
func init() {
	address := os.Getenv("FAKE_CLOUD")
	transport = func() *http.Transport { return fakecloud.Transport(address) }
	billingGap, retryAfter, useKeyring = time.Millisecond, time.Millisecond, false
}
