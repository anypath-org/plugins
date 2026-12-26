// Command server runs fakecloud for the browser test. It writes its address
// and the Google key, then takes one JSON change per line.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"time"

	"anypath.org/plugins/clouds-service/fakecloud"
)

func main() {
	c := fakecloud.New(time.Now())
	b, _ := json.Marshal(map[string]string{"address": c.Address(), "key": c.GoogleKey(), "id": fakecloud.KeyID, "secret": fakecloud.KeySecret})
	fmt.Println(string(b))
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		c.Set(func(c *fakecloud.Cloud) {
			var v struct {
				Fail     map[string]string
				Balance  string
				NoExport *bool
				Agent    *bool
			}
			json.Unmarshal(in.Bytes(), &v)
			if v.Fail != nil {
				c.Fail = v.Fail
			}
			if v.Balance != "" {
				c.Balance = v.Balance
			}
			if v.Agent != nil {
				c.Agent = *v.Agent
			}
			if v.NoExport != nil {
				c.NoExport = *v.NoExport
			}
		})
		fmt.Println("{}")
	}
}
