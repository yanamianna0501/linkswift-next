package verify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"testing"
	"time"
)

type observedReader struct {
	*bytes.Reader
	started chan struct{}
	offset  int64
}

func (r *observedReader) ReadAt(buf []byte, off int64) (int, error) {
	if off != r.offset {
		return 0, errors.New("non-sequential read")
	}
	if off == 0 {
		close(r.started)
	}
	n, err := r.Reader.ReadAt(buf, off)
	r.offset += int64(n)
	return n, err
}

func TestPipelineReadsEachByteOnceAndStartsBeforeFinish(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789abcdef"), 32768)
	r := &observedReader{Reader: bytes.NewReader(data), started: make(chan struct{})}
	p := Start(t.Context(), r)
	defer p.Close()
	p.Advance(137)
	select {
	case <-r.started:
	case <-time.After(3 * time.Second):
		t.Fatal("did not hash the available prefix")
	}
	for end := 138; end < len(data); end += 73 {
		p.Advance(int64(end))
	}
	sum, err := p.Finish(int64(len(data)))
	if err != nil || sum != fmt.Sprintf("%x", sha256.Sum256(data)) || r.offset != int64(len(data)) {
		t.Fatal("incorrect prefix hash", sum, r.offset, err)
	}
}

func TestPipelineRejectsTruncationAndCancellation(t *testing.T) {
	p := Start(t.Context(), bytes.NewReader([]byte("abc")))
	defer p.Close()
	p.Advance(4)
	if digest, err := p.Finish(4); err == nil || digest != "" {
		t.Fatal("accepted truncated data", digest)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	p = Start(ctx, bytes.NewReader(nil))
	defer p.Close()
	if digest, err := p.Finish(0); !errors.Is(err, context.Canceled) || digest != "" {
		t.Fatal("accepted canceled verification", digest, err)
	}
}
