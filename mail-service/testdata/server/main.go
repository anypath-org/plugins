// Command server runs fakemail for the browser tests. It prints its ports as
// JSON and then answers commands from standard input, one JSON a line:
// {"add": folder, "raw": mail}, {"sent": true}, {"cut": true}.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"

	"anypath.org/plugins/mail-service/fakemail"
)

func main() {
	s, err := fakemail.Start(os.Args[1])
	if err != nil {
		panic(err)
	}
	os.WriteFile(os.Args[2], s.PEM, 0600)
	say := func(v any) { b, _ := json.Marshal(v); fmt.Println(string(b)) }
	say(map[string]any{"imap": s.IMAP, "smtp": s.SMTP, "submit": s.Submit, "microsoft": s.Microsoft})
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 32<<20)
	for in.Scan() {
		var c struct {
			Add, Raw  string
			Sent, Cut bool
		}
		if err := json.Unmarshal(in.Bytes(), &c); err != nil {
			panic(err)
		}
		switch {
		case c.Add != "":
			say(s.Add(c.Add, c.Raw))
		case c.Sent:
			say(s.Sent())
		case c.Cut:
			s.Cut()
			say(true)
		}
	}
}
