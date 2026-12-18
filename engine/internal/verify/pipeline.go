package verify

import (
	"context"
	"crypto/sha256"
	"encoding"
	"encoding/hex"
	"errors"
	"hash"
	"io"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

// Pipeline has one producer. Only advertise bytes that will not be rewritten.
// On retry or cancellation, Close joins the reader before truncation or reuse.
type Pipeline struct {
	expected *ipc.ExpectedHash
	cancel   context.CancelFunc
	prefix   chan int64
	done     chan struct{}
	suspend  bool
	saved    HashState
	digest   string
	err      error
}

func Start(ctx context.Context, file io.ReaderAt) *Pipeline {
	return StartHash(ctx, file, nil)
}

var ErrMismatch = errors.New("hash mismatch")

func StartHash(ctx context.Context, file io.ReaderAt, expected *ipc.ExpectedHash) *Pipeline {
	return ResumeHash(ctx, file, expected, HashState{}, 0)
}

// HashState is ephemeral. Only the coordinator that checked the staging
// identity and the committed prefix may reuse it.
type HashState struct {
	offset         int64
	primary, extra []byte
}

func ResumeHash(ctx context.Context, file io.ReaderAt, expected *ipc.ExpectedHash, state HashState, prefix int64) *Pipeline {
	ctx, cancel := context.WithCancel(ctx)
	p := &Pipeline{expected: expected, cancel: cancel, prefix: make(chan int64, 1), done: make(chan struct{})}
	if state.offset > prefix {
		state = HashState{} // A previously contiguous chunk was invalidated.
	}
	go p.run(ctx, file, state)
	if prefix > 0 {
		p.Advance(prefix)
	}
	return p
}

// Some crypto providers disable exporting or importing the internal state.
// Never mix a restored digest with a fresh one if either operation fails.
func marshal(h hash.Hash) (data []byte) {
	defer func() {
		if recover() != nil {
			data = nil
		}
	}()
	if m, ok := h.(encoding.BinaryMarshaler); ok {
		if b, err := m.MarshalBinary(); err == nil {
			return b
		}
	}
	return nil
}

func restore(h hash.Hash, data []byte) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	u, ok := h.(encoding.BinaryUnmarshaler)
	return ok && len(data) > 0 && u.UnmarshalBinary(data) == nil
}

func (p *Pipeline) run(ctx context.Context, file io.ReaderAt, state HashState) {
	defer close(p.done)
	if !Supports(p.expected) {
		p.err = ErrUnavailable
		return
	}
	h := sha256.New()
	var extra hash.Hash
	if p.expected != nil && p.expected.Algorithm != "sha256" {
		extra = algorithms[p.expected.Algorithm]()
	}
	var offset int64
	if state.offset > 0 {
		if restore(h, state.primary) && (extra == nil || restore(extra, state.extra)) {
			offset = state.offset
		} else {
			h = sha256.New()
			if extra != nil {
				extra = algorithms[p.expected.Algorithm]()
			}
		}
	}
	var writer io.Writer = h
	if extra != nil {
		writer = io.MultiWriter(h, extra)
	}
	buf := make([]byte, fetch.BufferSize)
	for {
		select {
		case <-ctx.Done():
			p.err = ctx.Err()
			return
		case end, ok := <-p.prefix:
			if !ok {
				if p.suspend {
					if offset > 0 {
						p.saved = HashState{offset: offset, primary: marshal(h)}
						if extra != nil {
							p.saved.extra = marshal(extra)
						}
					}
					return
				}
				p.digest = hex.EncodeToString(h.Sum(nil))
				actual := p.digest
				if extra != nil {
					actual = hex.EncodeToString(extra.Sum(nil))
				}
				if p.expected != nil && actual != p.expected.Value {
					p.err = ErrMismatch
				}
				return
			}
			if p.err = readPrefix(ctx, file, writer, buf, offset, end); p.err != nil {
				return
			}
			offset = end
		}
	}
}

// Advance coalesces progress without blocking network workers on disk reads.
func (p *Pipeline) Advance(end int64) {
	select {
	case p.prefix <- end:
	default:
		// Keep the newest contiguous offset, even if the reader just woke up.
		select {
		case <-p.prefix:
		default:
		}
		p.prefix <- end
	}
}

// Finish waits for the ordered tail. The producer must not call Advance again.
func (p *Pipeline) Finish(size int64) (string, error) {
	p.Advance(size)
	close(p.prefix)
	<-p.done
	return p.digest, p.err
}

// Suspend drains the last advertised prefix and joins the reader. Closing
// prefix publishes suspend to the reader before it sees the end of input.
func (p *Pipeline) Suspend() HashState {
	p.suspend = true
	close(p.prefix)
	<-p.done
	p.cancel()
	return p.saved
}

func (p *Pipeline) Close() {
	p.cancel()
	<-p.done
}
