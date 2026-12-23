package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// scanner follows a terminal's output far enough to tell a bell from the end
// of a title, and to know which modes programs have switched.
type scanner struct {
	state byte // 0 text, else what is being read: e(scape), c(si), s(tring), t: escape in a string
	args  []byte
	modes map[int]bool // private modes that differ from their defaults
	keys  bool         // application keypad
}

// Modes that are on in a new terminal.
var modeOn = map[int]bool{7: true, 25: true}

// feed reads one byte and reports a bell.
func (s *scanner) feed(b byte) (bell bool) {
	switch s.state {
	case 0:
		if b == 0x1B {
			s.state = 'e'
		}
		return b == 7
	case 'e':
		s.state = 0
		switch b {
		case '[':
			s.state, s.args = 'c', s.args[:0]
		case ']', 'P', '_', '^', 'X':
			s.state = 's'
		case 0x1B:
			s.state = 'e'
		case '=':
			s.keys = true
		case '>':
			s.keys = false
		case 'c':
			s.modes, s.keys = nil, false
		}
	case 'c':
		switch {
		case b == 0x1B:
			s.state = 'e'
		case b == 7:
			return true
		case b == 0x18 || b == 0x1A:
			s.state = 0
		case b >= 0x40 && b <= 0x7E:
			s.state = 0
			s.control(b)
		case len(s.args) < 64:
			s.args = append(s.args, b)
		}
	case 's':
		switch b {
		case 7, 0x18, 0x1A:
			s.state = 0
		case 0x1B:
			s.state = 't'
		}
	case 't':
		if s.state = 0; b != '\\' {
			s.state = 'e'
			return s.feed(b)
		}
	}
	return false
}

func (s *scanner) control(final byte) {
	a := string(s.args)
	if final == 'p' && a == "!" {
		s.modes, s.keys = nil, false
	}
	if final != 'h' && final != 'l' || !strings.HasPrefix(a, "?") {
		return
	}
	for _, x := range strings.Split(a[1:], ";") {
		n, err := strconv.Atoi(x)
		if err != nil || n == 2026 { // a synchronized update is over by the time it is shown again
			continue
		}
		if s.modes == nil {
			s.modes = map[int]bool{}
		}
		if on := final == 'h'; on == modeOn[n] {
			delete(s.modes, n)
		} else {
			s.modes[n] = on
		}
	}
}

// restore returns what sets a new terminal to the followed modes.
func (s *scanner) restore() string {
	var list []int
	for n := range s.modes {
		list = append(list, n)
	}
	// The other screen (1049 and the like) first: cursor modes follow it.
	slices.Sort(list)
	slices.Reverse(list)
	var b strings.Builder
	for _, n := range list {
		c := 'l'
		if s.modes[n] {
			c = 'h'
		}
		fmt.Fprintf(&b, "\x1b[?%d%c", n, c)
	}
	if s.keys {
		b.WriteString("\x1b=")
	}
	return b.String()
}

const (
	keepLimit  = 2 << 20 // output kept for a view that comes back
	keepSlack  = 512 << 10
	chunkLimit = 256 << 10 // of one answer; JSON may make it six times longer
	lagLimit   = 1 << 20   // how far a view may be behind before output waits
)

// record is the latest output of a session. Positions count all bytes since
// it started.
type record struct {
	data  []byte
	start int64
	head  scanner // at start
	live  scanner // at the end
}

func (r *record) end() int64 { return r.start + int64(len(r.data)) }

// add appends output and reports whether a bell was in it.
func (r *record) add(p []byte) (bell bool) {
	for _, b := range p {
		if r.live.feed(b) {
			bell = true
		}
	}
	r.data = append(r.data, p...)
	if len(r.data) > keepLimit+keepSlack {
		r.trim(len(r.data) - keepLimit)
	}
	return
}

// trim drops at least n bytes, up to the end of a line where one is near,
// and never the first half of a sequence or character.
func (r *record) trim(n int) {
	for i, b := range r.data {
		r.head.feed(b)
		if i+1 < n || r.head.state != 0 || i+1 < len(r.data) && !utf8.RuneStart(r.data[i+1]) {
			continue
		}
		if b == '\n' || i+1 > n+64<<10 || i+1 == len(r.data) {
			r.start += int64(i + 1)
			r.data = append(make([]byte, 0, keepLimit+keepSlack+32<<10), r.data[i+1:]...)
			return
		}
	}
	r.start += int64(len(r.data))
	r.data = r.data[:0]
}

// chunk returns output from a position on, and the position after it. Where
// that is no longer kept, reset tells to start from an empty terminal.
func (r *record) chunk(from int64, over bool) (text string, next int64, reset bool) {
	if from < r.start || from > r.end() {
		from, reset = r.start, true
	}
	p := r.data[from-r.start:]
	if len(p) > chunkLimit {
		p = p[:chunkLimit]
		over = false
	}
	if !over {
		p = whole(p)
	}
	text = string(p)
	if reset {
		text = r.head.restore() + text
	}
	return text, from + int64(len(p)), reset
}

// whole leaves out a character that has only begun.
func whole(p []byte) []byte {
	for i := 1; i <= min(utf8.UTFMax-1, len(p)); i++ {
		if b := p[len(p)-i]; utf8.RuneStart(b) {
			if b >= 0xC0 && !utf8.FullRune(p[len(p)-i:]) {
				return p[:len(p)-i]
			}
			break
		}
	}
	return p
}
