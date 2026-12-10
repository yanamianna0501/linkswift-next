package queue

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

const maxGenerations = 3 // Limit repeated representation changes within one run.

func (e *Engine) start(j *job, source ipc.Source) {
	ctx, cancel := context.WithCancel(e.ctx)
	j.cancel, j.done, j.stop = cancel, make(chan struct{}), ""
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		failure := e.run(ctx, j, source)
		cancel()
		e.mu.Lock()
		defer e.mu.Unlock()
		switch {
		case j.stop != "":
			e.stopJob(j, j.stop)
		case e.ctx.Err() != nil || failure == nil:
		case failure.Code == "AUTH_EXPIRED":
			e.phase(j, "needs_source", failure.Code)
		case failure.Code == "HASH_MISMATCH":
			e.clear(j)
			e.phase(j, "failed", failure.Code)
			e.remove(j)
		default:
			e.phase(j, "failed", failure.Code)
		}
		close(j.done)
		j.done, j.cancel, j.stop = nil, nil, ""
	}()
}

func (e *Engine) run(ctx context.Context, j *job, source ipc.Source) *fetch.Failure {
	dest, err := policy.Parse(source.URL)
	if err != nil {
		return fetch.Fault("DENIED")
	}
	origin, _ := policy.Origin(dest)
	for generation := 0; generation < maxGenerations; generation++ {
		e.mu.Lock()
		if ctx.Err() != nil {
			e.mu.Unlock()
			return nil
		}
		ok := e.phase(j, "probing", "")
		e.mu.Unlock()
		if !ok {
			return fetch.Fault("IO")
		}

		var result probe.Result
		failure := e.retry(ctx, j.record.Spec.JobID, origin, func() *fetch.Failure {
			var failure *fetch.Failure
			result, failure = probe.Get(ctx, e.client, source, j.record.Spec.ExpectedBytes)
			return failure
		})
		if failure != nil || ctx.Err() != nil {
			return failure
		}

		failure = e.transfer(ctx, j, source, origin, result)
		if ctx.Err() != nil || failure == nil || failure.Code != "SOURCE_CHANGED" {
			return failure
		}

		e.mu.Lock()
		j.record.Generation++
		e.clear(j)
		j.record.Mode = "unknown"
		j.record.Size = -1
		err := e.store.Save(&j.record, nil)
		e.mu.Unlock()
		if err != nil || !e.remove(j) {
			return fetch.Fault("IO")
		}
	}
	return fetch.Fault("SOURCE_CHANGED")
}

func (e *Engine) retry(ctx context.Context, id, origin string, run func() *fetch.Failure) *fetch.Failure {
	var failure *fetch.Failure
	for attempt := 1; attempt <= fetch.Attempts; attempt++ {
		e.slots.do(ctx, id, origin, func() { failure = run() })
		if failure == nil || !failure.Retry || ctx.Err() != nil || attempt == fetch.Attempts {
			return failure
		}
		timer := time.NewTimer(fetch.Backoff(attempt, failure.After))
		select {
		case <-ctx.Done():
			timer.Stop()
			return failure
		case <-timer.C:
		}
	}
	return failure
}

func (e *Engine) prepare(ctx context.Context, j *job, file *os.File, result probe.Result) *fetch.Failure {
	info, err := file.Stat()
	if err != nil {
		return fetch.Fault("IO")
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if ctx.Err() != nil {
		return fetch.Fault("IO")
	}
	j.resetAttempts()
	resume := result.Mode == "range" && result.ETag != "" && result.ETag == j.record.ETag &&
		result.Size == j.record.Size && info.Size() == result.Size
	if !resume {
		if len(j.record.Bitmap) != 0 && j.record.ETag != "" {
			j.record.Generation++
		}
		e.clear(j)
		// Invalidate the old durable bitmap before modifying its staging data.
		if err := e.store.Save(&j.record, nil); err != nil {
			return fetch.Fault("IO")
		}
		length := int64(0)
		if result.Mode == "range" {
			length = result.Size
		}
		if err := file.Truncate(length); err != nil {
			return fetch.Fault("IO")
		}
	}
	j.record.Mode, j.record.Size, j.record.ETag = result.Mode, result.Size, result.ETag
	j.baseline, j.began = j.bytes, time.Now()
	if !e.phase(j, "downloading", "") {
		return fetch.Fault("IO")
	}
	return nil
}

func (e *Engine) transfer(ctx context.Context, j *job, source ipc.Source, origin string, result probe.Result) *fetch.Failure {
	part, err := e.partPath(&j.record, true)
	if err != nil {
		return fetch.Fault("IO")
	}
	file, err := openPart(part)
	if err != nil {
		return fetch.Fault("IO")
	}
	defer file.Close()
	if err := checkpoint.SyncDir(filepath.Dir(part)); err != nil {
		return fetch.Fault("IO")
	}
	if failure := e.prepare(ctx, j, file, result); failure != nil {
		return failure
	}

	var failure *fetch.Failure
	size := result.Size
	if result.Mode == "range" {
		failure = e.ranges(ctx, j, source, origin, file, result)
	} else {
		size, failure = e.stream(ctx, j, source, origin, file, size)
	}
	if failure != nil || ctx.Err() != nil {
		return failure
	}
	if err := file.Sync(); err != nil {
		return fetch.Fault("IO")
	}

	e.mu.Lock()
	j.record.Size = size
	ok := e.phase(j, "verifying", "")
	e.mu.Unlock()
	if !ok {
		return fetch.Fault("IO")
	}
	var digest string
	e.slots.do(ctx, j.record.Spec.JobID, "", func() { digest, err = verify.SHA256(ctx, file, size) })
	if ctx.Err() != nil {
		return nil
	}
	if err != nil {
		return fetch.Fault("IO")
	}
	if expected := j.record.Spec.ExpectedSHA256; expected != nil && digest != *expected {
		return fetch.Fault("HASH_MISMATCH")
	}
	if err := file.Close(); err != nil {
		return fetch.Fault("IO")
	}
	return e.publish(ctx, j, digest)
}

func (e *Engine) stream(ctx context.Context, j *job, source ipc.Source, origin string, file *os.File, size int64) (int64, *fetch.Failure) {
	var received int64
	failure := e.retry(ctx, j.record.Spec.JobID, origin, func() *fetch.Failure {
		now := time.Now()
		e.mu.Lock()
		j.bytes, j.baseline, j.began = 0, 0, now
		e.mu.Unlock()
		tick := now
		var failure *fetch.Failure
		received, failure = fetch.Stream(ctx, e.client, source, file, size, func(bytes int64) {
			now = time.Now()
			if now.Sub(tick) < progressInterval {
				return
			}
			tick = now
			e.mu.Lock()
			j.bytes = bytes
			e.emit(j, false)
			e.mu.Unlock()
		})
		return failure
	})
	if failure == nil && ctx.Err() == nil {
		e.mu.Lock()
		j.bytes = received
		e.mu.Unlock()
	}
	return received, failure
}

func (e *Engine) publish(ctx context.Context, j *job, digest string) *fetch.Failure {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ctx.Err() != nil {
		return nil
	}
	j.record.Digest = digest
	part, err := e.partPath(&j.record, false)
	if err != nil {
		return fetch.Fault("IO")
	}
	dir, err := destinationDir(j.record.SaveDir, j.record.Spec.RelativePath, true)
	if err != nil {
		return fetch.Fault("IO")
	}
	for collision := 0; collision < 10_000; collision++ {
		name := verify.Candidate(j.record.Spec.FileName, collision)
		j.record.PublishName, j.record.MovePending = name, false
		if err := e.store.Save(&j.record, nil); err != nil {
			return fetch.Fault("IO")
		}
		err := e.publishCandidate(&j.record, part, filepath.Join(dir, name))
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return fetch.Fault("IO")
		}

		// Keep the recovery intent if syncing the publication fails.
		j.record.Phase = "completed"
		if syncPublication(part, dir, j.record.MovePending) == nil {
			j.record.Published, j.record.MovePending = true, false
			if e.store.Save(&j.record, nil) == nil {
				e.remove(j)
			}
		}
		e.emit(j, true)
		return nil
	}
	return fetch.Fault("CONFLICT")
}
