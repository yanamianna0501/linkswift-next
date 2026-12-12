package queue

import (
	"context"
	"os"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
)

type rangeOutcome struct {
	index, attempt int64
	failure        *fetch.Failure
}

type delayedRange struct {
	index, attempt int64
	due            time.Time
}

const maxDelayedRanges = 4 * jobLimit

func (e *Engine) ranges(parent context.Context, j *job, source ipc.Source, origin string, file *os.File,
	result probe.Result) *fetch.Failure {
	ctx, cancel := context.WithCancel(parent)
	results := make(chan rangeOutcome, jobLimit)
	active := 0
	defer func() {
		cancel()
		for ; active > 0; active-- {
			<-results
		}
		j.mu.Lock()
		clear(j.inFlight)
		j.mu.Unlock()
	}()
	pending := make([]delayedRange, 0, maxDelayedRanges)
	count := fetch.Count(result.Size)
	cursor := int64(0)
	for {
		for active < jobLimit && ctx.Err() == nil {
			now := time.Now()
			var work delayedRange
			if index := firstDue(pending, now); index >= 0 {
				work = pending[index]
				pending = append(pending[:index], pending[index+1:]...)
			} else if len(pending) < maxDelayedRanges {
				j.mu.Lock()
				for cursor < count && j.record.Has(cursor) {
					cursor++
				}
				j.mu.Unlock()
				if cursor == count {
					break
				}
				work = delayedRange{index: cursor, attempt: 1}
				cursor++
			} else {
				break
			}
			j.mu.Lock()
			j.inFlight[work.index] = true
			// A first attempt's count can be derived from its state.
			if work.attempt > 1 {
				j.attempts[work.index] = work.attempt
			}
			j.mu.Unlock()
			active++
			go func(index, attempt int64) {
				start, end := fetch.Bounds(index, result.Size)
				var failure *fetch.Failure
				e.slots.do(ctx, j.record.Spec.JobID, origin, func() {
					failure = fetch.Range(ctx, e.client, source, file, start, end, result.Size, result.ETag)
				})
				results <- rangeOutcome{index: index, attempt: attempt, failure: failure}
			}(work.index, work.attempt)
		}
		if ctx.Err() != nil || active == 0 && len(pending) == 0 {
			return nil
		}
		var alarm <-chan time.Time
		var timer *time.Timer
		if active < jobLimit && len(pending) > 0 {
			due := pending[0].due
			for _, work := range pending[1:] {
				if work.due.Before(due) {
					due = work.due
				}
			}
			timer = time.NewTimer(time.Until(due))
			alarm = timer.C
		}
		select {
		case <-ctx.Done():
		case <-alarm:
		case outcome := <-results:
			active--
			if timer != nil {
				timer.Stop()
			}
			j.mu.Lock()
			delete(j.inFlight, outcome.index)
			if ctx.Err() != nil {
				j.mu.Unlock()
				return nil
			}
			failure := outcome.failure
			if failure == nil {
				failure = e.commit(j, file, outcome.index)
			} else {
				j.attempts[outcome.index] = outcome.attempt
			}
			j.mu.Unlock()
			if failure != nil {
				if !failure.Retry || outcome.attempt == fetch.Attempts {
					return failure
				}
				delay := fetch.Backoff(int(outcome.attempt), failure.After)
				pending = append(pending, delayedRange{outcome.index, outcome.attempt + 1, time.Now().Add(delay)})
			}
		}
		if timer != nil {
			timer.Stop()
		}
	}
}

func firstDue(pending []delayedRange, now time.Time) int {
	for i, work := range pending {
		if !now.Before(work.due) {
			return i
		}
	}
	return -1
}

func (e *Engine) commit(j *job, file *os.File, index int64) *fetch.Failure {
	j.record.Mark(index)
	r := j.record
	if err := e.persist(j, &r, file); err != nil {
		j.record.Unmark(index)
		return fetch.Fault("IO")
	}
	j.record.SequenceEnd = r.SequenceEnd
	start, end := fetch.Bounds(index, j.record.Size)
	j.bytes += end - start + 1
	j.committed++
	if e.emit(j, false) != nil {
		return fetch.Fault("IO")
	}
	return nil
}
