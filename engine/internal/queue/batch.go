package queue

import (
	"os"
	"slices"
	"time"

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
	indices  []int64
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

func (b *rangeBatch) add(work rangeWork) {
	if len(b.indices) == 0 {
		b.deadline = time.Now().Add(batchDelay)
	}
	for i := work.index; i < work.index+work.chunks; i++ {
		b.indices = append(b.indices, i)
	}
}

func (e *Engine) stage(j *job, file *os.File, b *rangeBatch, work rangeWork) *fetch.Failure {
	if int64(len(b.indices))+work.chunks > batchChunks {
		if err := e.flush(j, file, b); err != nil {
			return err
		}
	}
	b.add(work)
	if int64(len(b.indices)) >= batchChunks {
		return e.flush(j, file, b)
	}
	return nil
}

func (e *Engine) flush(j *job, file *os.File, b *rangeBatch) *fetch.Failure {
	if len(b.indices) == 0 {
		return nil
	}
	indices := b.indices
	b.indices, b.deadline = b.indices[:0], time.Time{}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.waitWriter()
	r := j.record
	if err := e.persist(j, &r, file, indices...); err != nil {
		return fetch.Fault("IO")
	}
	j.record.Bitmap, j.record.SequenceEnd = r.Bitmap, r.SequenceEnd
	for _, i := range indices {
		delete(j.inFlight, i)
		start, end := fetch.Bounds(i, j.record.Size)
		j.bytes += end - start + 1
		j.committed++
	}
	b.advance(j)
	if e.emit(j, false) != nil {
		return fetch.Fault("IO")
	}
	return nil
}

// rollback removes both unsynced and already checkpointed boundaries of
// one malformed response. Other owners' data remains resumable.
func (e *Engine) rollback(j *job, b *rangeBatch, units []int64) error {
	if len(units) == 0 {
		return nil
	}
	b.indices = slices.DeleteFunc(b.indices, func(i int64) bool { return slices.Contains(units, i) })
	if len(b.indices) == 0 {
		b.deadline = time.Time{}
	}
	j.lockWriter()
	defer j.mu.Unlock()
	r := j.record
	r.Bitmap = slices.Clone(r.Bitmap)
	var count, bytes int64
	for _, i := range units {
		if r.Has(i) {
			r.Bitmap[i/8] &^= 1 << uint(i%8)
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
