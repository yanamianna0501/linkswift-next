package queue

import (
	"os"
	"slices"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

const (
	batchDelay  = 150 * time.Millisecond
	batchChunks = maxRangeChunks
)

// The coordinator owns the pending list. Until Save has synced both files,
// a finished request still appears in flight and its bitmap bits stay clear.
type rangeBatch struct {
	chunks   []checkpoint.Chunk
	deadline time.Time
	prefix   int64 // first chunk not yet offered to the verifier
	pipeline *verify.Pipeline
}

// Caller holds j.mu. Recovered chunks may already form part of the prefix.
func (b *rangeBatch) advance(j *job) {
	before := b.prefix
	for j.record.Has(b.prefix) {
		b.prefix++
	}
	if b.prefix != before {
		_, end := fetch.Bounds(b.prefix-1, j.record.Size)
		b.pipeline.Advance(end + 1)
	}
}

func (b *rangeBatch) add(chunk checkpoint.Chunk) {
	if len(b.chunks) == 0 {
		b.deadline = time.Now().Add(batchDelay)
	}
	b.chunks = append(b.chunks, chunk)
}

func (e *Engine) stage(j *job, file *os.File, b *rangeBatch, chunk checkpoint.Chunk) *fetch.Failure {
	b.add(chunk)
	if int64(len(b.chunks)) >= batchChunks {
		return e.flush(j, file, b)
	}
	return nil
}

func (e *Engine) flush(j *job, file *os.File, b *rangeBatch) *fetch.Failure {
	if len(b.chunks) == 0 {
		return nil
	}
	chunks := b.chunks
	b.chunks, b.deadline = b.chunks[:0], time.Time{}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.waitWriter()
	r := j.record
	if err := e.persist(j, &r, file, chunks...); err != nil {
		return fetch.LocalError(err)
	}
	j.record.Bitmap, j.record.ChunkDigests, j.record.SequenceEnd = r.Bitmap, r.ChunkDigests, r.SequenceEnd
	for _, chunk := range chunks {
		i := chunk.Index
		delete(j.inFlight, i)
		start, end := fetch.Bounds(i, j.record.Size)
		j.bytes += end - start + 1
		j.committed++
	}
	b.advance(j)
	if err := e.emit(j, false); err != nil {
		return fetch.LocalError(err)
	}
	return nil
}

// rollback removes both unsynced and already checkpointed boundaries of
// one malformed response. Other owners' data remains resumable.
func (e *Engine) rollback(j *job, b *rangeBatch, units []int64) error {
	if len(units) == 0 {
		return nil
	}
	b.chunks = slices.DeleteFunc(b.chunks, func(c checkpoint.Chunk) bool { return slices.Contains(units, c.Index) })
	if len(b.chunks) == 0 {
		b.deadline = time.Time{}
	}
	j.lockWriter()
	defer j.mu.Unlock()
	r := j.record.WithChunks(nil)
	var count, bytes int64
	for _, i := range units {
		if r.Has(i) {
			r.Forget(i)
			start, end := fetch.Bounds(i, r.Size)
			count++
			bytes += end - start + 1
		}
	}
	if count == 0 {
		return nil
	}
	if err := e.persist(j, &r, nil); err != nil {
		// Even if storage failed, never allow another transfer to reuse a
		// suspect bitmap. A missing part forces fresh preparation on restart.
		j.discardPart = true
		return err
	}
	j.record = r
	j.committed -= count
	j.bytes -= bytes
	return e.emit(j, true)
}
