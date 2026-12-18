package verify

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/ipc"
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

func TestResumeHashReadsOnlyTailAcrossSuspensions(t *testing.T) {
	data := bytes.Repeat([]byte("abcdef"), 50000)
	want := fmt.Sprintf("%x", sha256.Sum256(data))
	for _, name := range Algorithms() {
		t.Run(name, func(t *testing.T) {
			algorithm := ipc.HashAlgorithm(name)
			h := algorithms[algorithm]()
			h.Write(data)
			expected := &ipc.ExpectedHash{Algorithm: algorithm, Value: fmt.Sprintf("%x", h.Sum(nil))}
			r := &observedReader{Reader: bytes.NewReader(data), started: make(chan struct{})}
			p := StartHash(t.Context(), r, expected)
			for _, end := range []int64{137, 131075} {
				p.Advance(end)
				state := p.Suspend()
				if state.offset != end || r.offset != end {
					t.Fatal("did not drain prefix", end, state.offset, r.offset)
				}
				if len(state.primary) == 0 || name != "sha256" && len(state.extra) == 0 {
					t.Skip("provider does not export hash state")
				}
				p = ResumeHash(t.Context(), r, expected, state, end)
			}
			defer p.Close()
			if got, err := p.Finish(int64(len(data))); err != nil || got != want || r.offset != int64(len(data)) {
				t.Fatal(got, err, r.offset)
			}
		})
	}
}

type opaqueHash struct{ hash.Hash }
type restrictedHash struct{ hash.Hash }

func (restrictedHash) MarshalBinary() ([]byte, error) { panic("export disabled") }
func (restrictedHash) UnmarshalBinary([]byte) error   { panic("import disabled") }

func TestHashStateFallback(t *testing.T) {
	for _, h := range []hash.Hash{opaqueHash{sha256.New()}, restrictedHash{sha256.New()}} {
		if marshal(h) != nil || restore(h, []byte{1}) {
			t.Fatal("accepted restricted hash state")
		}
	}
	data := []byte("reconstruct both digests")
	var expected *ipc.ExpectedHash
	if algorithms["sha1"] != nil {
		expected = &ipc.ExpectedHash{Algorithm: "sha1", Value: fmt.Sprintf("%x", sha1.Sum(data))}
	}
	p := StartHash(t.Context(), bytes.NewReader(data), expected)
	p.Advance(7)
	state := p.Suspend()
	cases := []HashState{
		{offset: 7, primary: []byte("invalid"), extra: state.extra},
		{offset: 7},
	}
	if expected != nil {
		cases = append(cases, HashState{offset: 7, primary: state.primary, extra: []byte("invalid")})
	}
	for _, broken := range cases {
		r := &observedReader{Reader: bytes.NewReader(data), started: make(chan struct{})}
		p := ResumeHash(t.Context(), r, expected, broken, 7)
		got, err := p.Finish(int64(len(data)))
		p.Close()
		if err != nil || got != fmt.Sprintf("%x", sha256.Sum256(data)) || r.offset != int64(len(data)) {
			t.Fatal("did not restart at zero", got, err, r.offset)
		}
	}
}
