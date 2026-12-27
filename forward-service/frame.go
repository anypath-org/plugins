package main

import (
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"sync"
)

// The answer of /connect is a series of frames: four bytes of length, then
// data. Length 0 only keeps the connection from looking idle; frameEnd says
// the other side closed properly. An answer that just stops was cut.
const (
	frameEnd = 0xFFFFFFFF
	frameMax = 64 << 10
)

type frameWriter struct {
	mu   sync.Mutex
	w    io.Writer
	ctrl *http.ResponseController
}

func (f *frameWriter) send(size uint32, data []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	b := binary.BigEndian.AppendUint32(make([]byte, 0, 4+len(data)), size)
	if _, err := f.w.Write(append(b, data...)); err != nil {
		return err
	}
	return f.ctrl.Flush()
}
func (f *frameWriter) data(b []byte) error { return f.send(uint32(len(b)), b) }

var errCut = errors.New("连接中断")

// readFrame returns the next data, or io.EOF at the proper end.
func readFrame(r io.Reader, buf []byte) ([]byte, error) {
	for {
		var head [4]byte
		if _, err := io.ReadFull(r, head[:]); err != nil {
			return nil, errCut
		}
		switch n := binary.BigEndian.Uint32(head[:]); {
		case n == 0:
		case n == frameEnd:
			return nil, io.EOF
		case n > frameMax:
			return nil, errCut
		default:
			if _, err := io.ReadFull(r, buf[:n]); err != nil {
				return nil, errCut
			}
			return buf[:n], nil
		}
	}
}
