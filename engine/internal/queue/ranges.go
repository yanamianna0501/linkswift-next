package queue

import (
	"context"
	"crypto/sha256"
	"fmt"
	"hash"
	"io"
	"os"
	"sync/atomic"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

type rangeWork struct {
	index, chunks, attempt int64
	due                    time.Time
}

// Ownership ends only after the scheduler has joined the worker. Intermediate
// outcomes hand off complete chunks, never the suffix still being written.
type rangeOwner struct {
	cancel    context.CancelFunc
	began     atomic.Pointer[time.Time]
	written   atomic.Int64
	length    int64
	preempted bool    // coordinator only
	units     []int64 // complete boundaries from this response, including synced units
}

type rangeOutcome struct {
	owner     *rangeOwner
	digest    [sha256.Size]byte
	partial   bool
	preempted bool
	rangeWork
	bytes            int64
	elapsed, latency time.Duration
	failure          *fetch.Failure
}

var errPreempted = fmt.Errorf("range reassigned: %w", context.Canceled)

const maxDelayedRanges = 4 * jobLimit

type rangePlan struct {
	count, cursor int64
	pending       []rangeWork
	window        rangeWindow
	changed       <-chan struct{}
}

// take consumes a bounded retry or advances the cursor over a contiguous
// missing run. Neither a retry nor a fresh request may cross a committed bit.
func (p *rangePlan) take(j *job, now time.Time) (rangeWork, bool) {
	if now.Before(p.window.cooldown) {
		return rangeWork{}, false
	}
	// Both active and staged-but-not-durable units are still in flight.
	remaining := p.count - j.committed - int64(len(j.inFlight))
	width := p.window.width(remaining)
	for i, work := range p.pending {
		if now.Before(work.due) {
			continue
		}
		if work.chunks > width && len(p.pending) < maxDelayedRanges {
			p.pending[i].index += width
			p.pending[i].chunks -= width
			work.chunks = width
		} else {
			p.pending = append(p.pending[:i], p.pending[i+1:]...)
		}
		return work, true
	}
	if len(p.pending) >= maxDelayedRanges {
		return rangeWork{}, false
	}
	for p.cursor < p.count && j.record.Has(p.cursor) {
		p.cursor++
	}
	first := p.cursor
	for p.cursor < p.count && p.cursor-first < width && !j.record.Has(p.cursor) {
		p.cursor++
	}
	return rangeWork{index: first, chunks: p.cursor - first, attempt: 1}, first < p.count
}

// Earliest retry or checkpoint deadline. Backoff never holds a scheduler slot.
func (p *rangePlan) wake(active int, deadline time.Time) time.Time {
	if active < p.window.limit {
		for _, work := range p.pending {
			due := work.due
			if due.Before(p.window.cooldown) {
				due = p.window.cooldown
			}
			if deadline.IsZero() || due.Before(deadline) {
				deadline = due
			}
		}
	}
	return deadline
}

func (p *rangePlan) failed(j *job, out rangeOutcome) *fetch.Failure {
	j.mu.Lock()
	for i := out.index; i < out.index+out.chunks; i++ {
		delete(j.inFlight, i)
		j.attempts[i] = out.attempt
	}
	j.mu.Unlock()
	if !out.failure.Retry || out.attempt == fetch.Attempts {
		return out.failure
	}
	work := out.rangeWork
	work.attempt++
	p.window.retry(out.failure, work.due)
	p.pending = append(p.pending, work)
	return nil
}

// Range writes are sequential within each owner and aligned to chunk
// boundaries. Hash the exact bytes accepted by WriteAt without rereading disk.
type chunkWriter struct {
	file *os.File
	h    hash.Hash
}

func (w chunkWriter) WriteAt(p []byte, off int64) (int, error) {
	n, err := w.file.WriteAt(p, off)
	if err != nil || n != len(p) {
		return n, err
	}
	if written, err := w.h.Write(p); err != nil {
		return n, err
	} else if written != n {
		return n, io.ErrShortWrite
	}
	return n, nil
}

func (w chunkWriter) finish() (sum [sha256.Size]byte) {
	w.h.Sum(sum[:0])
	w.h.Reset()
	return sum
}

func (e *Engine) downloadRange(ctx context.Context, id, origin string, source ipc.Source,
	file *os.File, result probe.Result, work rangeWork, owner *rangeOwner, results chan<- rangeOutcome) {
	start, _ := fetch.Bounds(work.index, result.Size)
	end := start + owner.length - 1
	out := rangeOutcome{owner: owner, rangeWork: work, bytes: owner.length, failure: &fetch.Failure{Code: "RETRY_EXHAUSTED", Canceled: true}}
	e.slots.do(ctx, id, origin, func() {
		began := time.Now()
		owner.began.Store(&began)
		validators := fetch.Validators{ETag: result.ETag, LastModified: result.LastModified, FinalURL: result.FinalURL}
		writer := chunkWriter{file, sha256.New()}
		out.latency, out.failure = fetch.RangeProgress(ctx, e.client, source, writer, start, end, result.Size, validators, func(n int64) {
			owner.written.Store(n)
			// Hold the last unit back until the response ends at exactly the
			// requested byte. Earlier chunks are immutable even on disconnect.
			if n%fetch.ChunkSize == 0 && n < out.bytes {
				unit := out.rangeWork
				unit.chunks = 1
				results <- rangeOutcome{owner: owner, partial: true, rangeWork: unit, digest: writer.finish()}
				out.index++
				out.chunks--
			}
		})
		if out.failure == nil {
			out.digest = writer.finish()
		}
		out.preempted = out.failure != nil && out.failure.Canceled && context.Cause(ctx) == errPreempted
		out.elapsed = time.Since(began)
		if !out.preempted {
			out.due = e.slots.retryAt(origin, out.failure, int(work.attempt))
		}
	})
	results <- out
}

// A spare worker can take over the suffix of a multi-unit request. Exclude
// scheduler wait, allow for header latency and require a sustained 4x slowdown.
func (w *rangeWindow) preempt(active map[*rangeOwner]bool, now time.Time) time.Time {
	var check time.Time
	for owner := range active {
		written := owner.written.Load()
		if owner.preempted || owner.length <= fetch.ChunkSize || written >= owner.length {
			continue
		}
		if began := owner.began.Load(); began != nil {
			elapsed := now.Sub(*began)
			if elapsed >= max(500*time.Millisecond, 2*w.latency) && float64(written)/elapsed.Seconds() < w.rate/4 {
				owner.preempted = true
				owner.cancel()
				return time.Time{} // Wait for drain before redistributing.
			}
		}
		check = now.Add(100 * time.Millisecond)
	}
	return check
}

// wait returns a worker outcome, or an empty outcome to reschedule after
// a timer or cancellation. Once canceled, drain only owners that can send.
func (p *rangePlan) wait(ctx context.Context, active map[*rangeOwner]bool, deadline time.Time,
	results <-chan rangeOutcome) (out rangeOutcome, done bool) {
	canceled := ctx.Err() != nil
	if len(active) == 0 && (canceled || len(p.pending) == 0) {
		return out, true
	}
	if canceled {
		return <-results, false
	}
	due := p.wake(len(active), deadline)
	if len(active) < p.window.limit && len(p.pending) == 0 {
		check := p.window.preempt(active, time.Now())
		if !check.IsZero() && (due.IsZero() || check.Before(due)) {
			due = check
		}
	}
	var alarm <-chan time.Time
	if !due.IsZero() {
		alarm = time.After(time.Until(due))
	}
	select {
	case <-ctx.Done():
		return out, len(active) == 0
	case <-p.changed:
		return out, false
	case <-alarm:
		return out, false
	case out = <-results:
		return out, false
	}
}

// Caller holds j.mu. Recompute the contiguous boundary from durable bits
// before letting the verifier use the state from the previous descriptor.
func resumeBatch(ctx context.Context, file io.ReaderAt, j *job, saved verify.HashState) rangeBatch {
	var b rangeBatch
	for j.record.Has(b.prefix) {
		b.prefix++
	}
	end := min(b.prefix*fetch.ChunkSize, j.record.Size)
	b.pipeline = verify.ResumeHash(ctx, file, j.record.Spec.ExpectedHash, saved, end)
	return b
}

func (e *Engine) ranges(parent context.Context, j *job, source ipc.Source, origin string, part *partLease,
	result probe.Result, window rangeWindow) (failure *fetch.Failure) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	// Each owner emits at most one outcome per unit. Capacity covers
	// every active response even while the coordinator is blocked in Sync.
	results := make(chan rangeOutcome, maxJobLimit*maxRangeChunks)
	active := make(map[*rangeOwner]bool)
	plan := rangePlan{count: fetch.Count(result.Size), window: window}
	file := part.file
	batch := rangeBatch{pipeline: part.pipeline}
	j.mu.Lock()
	id, generation := j.record.Spec.JobID, j.record.Generation
	batch.advance(j)
	j.mu.Unlock()

	// Drain through the same receiver even on pause or error so a worker can
	// always report the last completed boundary before releasing ownership.
	for {
		ceiling, changed := e.slots.window()
		plan.changed = changed
		if ceiling != plan.window.maximum() {
			if plan.window.limit == plan.window.maximum() {
				plan.window.limit = ceiling
			}
			plan.window.ceiling = ceiling
			plan.window.limit = min(plan.window.limit, ceiling)
		}
		if failure != nil {
			cancel()
		}
		if !batch.deadline.IsZero() && !time.Now().Before(batch.deadline) {
			if err := e.flush(j, file, &batch); err != nil {
				failure = err
				cancel()
			}
		}
		for len(active) < plan.window.limit && ctx.Err() == nil {
			j.mu.Lock()
			work, ok := plan.take(j, time.Now())
			if !ok {
				j.mu.Unlock()
				break
			}
			for i := work.index; i < work.index+work.chunks; i++ {
				j.inFlight[i] = true
				if work.attempt > 1 {
					j.attempts[i] = work.attempt
				}
			}
			j.mu.Unlock()
			attempt, stop := context.WithCancelCause(ctx)
			start, _ := fetch.Bounds(work.index, result.Size)
			_, end := fetch.Bounds(work.index+work.chunks-1, result.Size)
			owner := &rangeOwner{cancel: func() { stop(errPreempted) }, length: end - start + 1}
			active[owner] = true
			go e.downloadRange(attempt, id, origin, source, file, result, work, owner, results)
		}
		// No active worker or pending sync may retain the old descriptor.
		if len(active) == 0 && ctx.Err() == nil && part.path != "" && len(plan.pending) > 0 {
			until := plan.wake(0, time.Time{})
			if time.Until(until) >= longBackoff {
				if err := e.flush(j, file, &batch); err != nil {
					failure = err
					break
				}
				if err := e.backoff(ctx, part, until); err != nil {
					failure = fetch.LocalError(err)
					break
				}
				if part.pipeline != nil {
					continue
				}
				file = part.file
				// Finish runs after the range workers have been canceled.
				j.mu.Lock()
				if j.record.Generation != generation {
					j.mu.Unlock()
					failure = fetch.Fault("SOURCE_CHANGED")
					break
				}
				batch = resumeBatch(parent, file, j, part.saved)
				j.mu.Unlock()
				part.pipeline, part.saved = batch.pipeline, verify.HashState{}
				continue
			}
		}
		out, done := plan.wait(ctx, active, batch.deadline, results)
		if done {
			break
		}
		if !active[out.owner] {
			continue
		}
		if !out.partial {
			out.owner.cancel()
			delete(active, out.owner)
		}
		j.mu.Lock()
		current := j.record.Generation == generation
		j.mu.Unlock()
		if !current {
			batch.chunks = nil
			failure = fetch.Fault("SOURCE_CHANGED")
			continue
		}
		switch {
		case out.failure == nil:
			if out.partial {
				out.owner.units = append(out.owner.units, out.index)
			} else {
				plan.window.observe(out.bytes, out.elapsed, out.latency)
			}
			if err := e.stage(j, file, &batch, checkpoint.Chunk{Index: out.index, SHA256: out.digest}); err != nil {
				failure = err
			}
		case out.failure.Code == "RANGE_INVALID" || out.failure.Code == "SOURCE_CHANGED":
			// Structural errors invalidate the response even if another worker
			// has already triggered cancellation. Never retry with this hash.
			if err := e.rollback(j, &batch, out.owner.units); err != nil {
				failure = fetch.LocalError(err)
			} else if failure == nil || failure.CanFailover() && !out.failure.CanFailover() {
				failure = out.failure
			}
		case ctx.Err() != nil:
			// A worker can still report a real disk or authorization failure
			// while draining after a different worker requested rotation.
			if failure.CanFailover() && !out.failure.Canceled && !out.failure.CanFailover() {
				failure = out.failure
			}
		case part.rotate && out.failure.CanFailover() && !out.preempted:
			failure = out.failure
		case out.preempted:
			// Cancellation is not a network retry. Only the drained suffix is
			// unclaimed, with its original retry budget.
			j.mu.Lock()
			for i := out.index; i < out.index+out.chunks; i++ {
				delete(j.inFlight, i)
			}
			j.mu.Unlock()
			plan.pending = append(plan.pending, out.rangeWork)
		default:
			failure = plan.failed(j, out)
		}
	}
	if err := e.flush(j, file, &batch); err != nil {
		failure = err
	} else if parent.Err() == nil && failure == nil && batch.prefix != plan.count {
		failure = fetch.Fault("IO")
	}
	j.mu.Lock()
	clear(j.inFlight)
	j.mu.Unlock()
	return failure
}
