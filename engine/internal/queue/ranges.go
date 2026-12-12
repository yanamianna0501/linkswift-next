package queue

import (
	"context"
	"os"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

type rangeWork struct {
	index, chunks, attempt int64
	due                    time.Time
}

type rangeOutcome struct {
	rangeWork
	bytes            int64
	elapsed, latency time.Duration
	failure          *fetch.Failure
}

const maxDelayedRanges = 4 * jobLimit

type rangePlan struct {
	count, cursor int64
	pending       []rangeWork
	window        rangeWindow
}

// take consumes a bounded retry or advances the cursor over a contiguous
// missing run. Neither a retry nor a fresh request may cross a committed bit.
func (p *rangePlan) take(j *job, now time.Time) (rangeWork, bool) {
	if now.Before(p.window.cooldown) {
		return rangeWork{}, false
	}
	width := p.window.width(p.count)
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
	work.due = time.Now().Add(fetch.Backoff(int(work.attempt), out.failure.After))
	work.attempt++
	p.window.retry(out.failure, work.due)
	p.pending = append(p.pending, work)
	return nil
}

func (e *Engine) ranges(parent context.Context, j *job, source ipc.Source, origin string, file *os.File,
	result probe.Result, pipeline *verify.Pipeline) (failure *fetch.Failure) {
	ctx, cancel := context.WithCancel(parent)
	results := make(chan rangeOutcome, jobLimit)
	active := 0
	plan := rangePlan{count: fetch.Count(result.Size), window: rangeWindow{limit: jobLimit}}
	batch := rangeBatch{pipeline: pipeline}
	j.mu.Lock()
	id := j.record.Spec.JobID
	batch.advance(j)
	j.mu.Unlock()
	defer func() {
		cancel()
		for ; active > 0; active-- {
			<-results
		}
		// Flush a partial batch on completion, pause, shutdown or network
		// failure. Only a fully committed prefix can proceed to publication.
		if err := e.flush(j, file, &batch); err != nil {
			failure = err
		} else if parent.Err() == nil && failure == nil && batch.prefix != plan.count {
			failure = fetch.Fault("IO")
		}
		j.mu.Lock()
		clear(j.inFlight)
		j.mu.Unlock()
	}()
	for {
		if !batch.deadline.IsZero() && !time.Now().Before(batch.deadline) {
			if err := e.flush(j, file, &batch); err != nil {
				return err
			}
		}
		for active < plan.window.limit && ctx.Err() == nil {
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
			active++
			go func() {
				start, _ := fetch.Bounds(work.index, result.Size)
				_, end := fetch.Bounds(work.index+work.chunks-1, result.Size)
				out := rangeOutcome{rangeWork: work, bytes: end - start + 1}
				e.slots.do(ctx, id, origin, func() {
					began := time.Now()
					out.latency, out.failure = fetch.Range(ctx, e.client, source, file, start, end, result.Size, result.ETag)
					out.elapsed = time.Since(began)
				})
				results <- out
			}()
		}
		if ctx.Err() != nil || active == 0 && len(plan.pending) == 0 {
			return nil
		}
		var alarm <-chan time.Time
		if due := plan.wake(active, batch.deadline); !due.IsZero() {
			alarm = time.After(time.Until(due))
		}
		select {
		case <-ctx.Done():
			return nil
		case <-alarm:
		case out := <-results:
			active--
			if ctx.Err() != nil {
				return nil // A canceled scheduler admission can return without running.
			}
			if out.failure != nil {
				if err := plan.failed(j, out); err != nil {
					return err
				}
				continue
			}
			plan.window.observe(out.bytes, out.elapsed, out.latency)
			if err := e.stage(j, file, &batch, out.rangeWork); err != nil {
				return err
			}
		}
	}
}
