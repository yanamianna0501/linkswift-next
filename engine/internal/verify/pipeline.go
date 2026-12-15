package verify

import (
	"context"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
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
	digest   string
	err      error
}

func Start(ctx context.Context, file io.ReaderAt) *Pipeline {
	return StartHash(ctx, file, nil)
}

var ErrMismatch = errors.New("hash mismatch")

func StartHash(ctx context.Context, file io.ReaderAt, expected *ipc.ExpectedHash) *Pipeline {
	ctx, cancel := context.WithCancel(ctx)
	p := &Pipeline{expected: expected, cancel: cancel, prefix: make(chan int64, 1), done: make(chan struct{})}
	go p.run(ctx, file)
	return p
}

func (p *Pipeline) run(ctx context.Context, file io.ReaderAt) {
	defer close(p.done)
	h := sha256.New()
	var writer io.Writer = h
	var extra hash.Hash
	if p.expected != nil {
		switch p.expected.Algorithm {
		case "md5":
			extra = md5.New()
		case "sha1":
			extra = sha1.New()
		case "sha256":
			extra = h
		default:
			p.err = ErrMismatch
			return
		}
		if extra != h {
			writer = io.MultiWriter(h, extra)
		}
	}
	buf := make([]byte, fetch.BufferSize)
	var offset int64
	for {
		select {
		case <-ctx.Done():
			p.err = ctx.Err()
			return
		case end, ok := <-p.prefix:
			if !ok {
				p.digest = hex.EncodeToString(h.Sum(nil))
				if extra != nil && hex.EncodeToString(extra.Sum(nil)) != p.expected.Value {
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

func (p *Pipeline) Close() {
	p.cancel()
	<-p.done
}
