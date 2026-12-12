package queue

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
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
	run := &runResult{done: make(chan struct{})}
	j.cancel, j.result, j.stop = cancel, run, ""
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		failure := e.run(ctx, j, source)
		cancel()
		j.mu.Lock()
		defer j.mu.Unlock()
		var err error
		switch {
		case j.stop != "":
			err = e.stopJob(j, j.stop)
		case e.ctx.Err() != nil || failure == nil:
		case failure.Code == "AUTH_EXPIRED":
			err = e.phase(j, "needs_source", failure.Code)
		case failure.Code == "HASH_MISMATCH":
			e.clear(j)
			err = e.phase(j, "failed", failure.Code)
			if err == nil {
				err = e.removePart(&j.record)
			}
		default:
			err = e.phase(j, "failed", failure.Code)
		}
		if err != nil {
			run.code = "IO"
		}
		run.snapshot = j.snapshot()
		j.result, j.cancel, j.stop = nil, nil, ""
		e.remember(j)
		close(run.done)
	}()
}

func (e *Engine) run(ctx context.Context, j *job, source ipc.Source) *fetch.Failure {
	dest, err := policy.Parse(source.URL)
	if err != nil {
		return fetch.Fault("DENIED")
	}
	origin, _ := policy.Origin(dest)
	for generation := 0; generation < maxGenerations; generation++ {
		j.mu.Lock()
		if ctx.Err() != nil {
			j.mu.Unlock()
			return nil
		}
		phaseErr := e.phase(j, "probing", "")
		j.mu.Unlock()
		if phaseErr != nil {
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

		j.mu.Lock()
		j.record.Generation++
		e.clear(j)
		j.record.Mode = "unknown"
		j.record.Size = -1
		err := e.save(&j.record, nil)
		j.mu.Unlock()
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

// Keep object selectors (including query-based IDs), stripping only known
// signing fields. A checkpoint stores a hash, never a source URL or ticket.
func resourceKey(spec ipc.Spec, raw string) string {
	u, err := policy.Parse(raw)
	if err != nil {
		return ""
	}
	origin, _ := policy.Origin(u)
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return ""
	}
	for key := range query {
		switch strings.ToLower(key) {
		case "signature", "sig", "sign", "token", "ticket", "expires", "access_token", "auth_key",
			"x-amz-algorithm", "x-amz-credential", "x-amz-date", "x-amz-expires", "x-amz-security-token", "x-amz-signature",
			"ossaccesskeyid", "security-token", "key-pair-id", "policy":
			if spec.Provider != "" && spec.FileID != "" {
				query.Del(key)
			}
		}
	}
	sum := sha256.Sum256([]byte(spec.Provider + "\x00" + spec.FileID + "\x00" + origin + u.EscapedPath() + "?" + query.Encode()))
	return hex.EncodeToString(sum[:])
}

func (e *Engine) prepare(ctx context.Context, j *job, file *os.File, result probe.Result, key string) *fetch.Failure {
	info, err := file.Stat()
	if err != nil {
		return fetch.Fault("IO")
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if ctx.Err() != nil {
		return fetch.Fault("IO")
	}
	j.resetAttempts()
	sameResource := j.record.Spec.ExpectedSHA256 != nil || (key != "" && key == j.record.ResourceKey)
	sameDate := j.record.LastModified == "" || result.LastModified == "" || j.record.LastModified == result.LastModified
	resume := sameResource && sameDate && j.record.Mode == "range" && result.Mode == "range" &&
		fetch.EntityTag(result.ETag) && result.ETag == j.record.ETag &&
		result.Size == j.record.Size && info.Size() == result.Size
	if !resume {
		if len(j.record.Bitmap) != 0 && j.record.ETag != "" {
			j.record.Generation++
		}
		e.clear(j)
		// Invalidate the old durable bitmap before modifying its staging data.
		if err := e.save(&j.record, nil); err != nil {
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
	j.record.Mode, j.record.Size = result.Mode, result.Size
	if fetch.EntityTag(result.ETag) {
		j.record.ETag = result.ETag
	}
	j.record.ResourceKey = key
	if result.LastModified != "" {
		j.record.LastModified = result.LastModified
	}
	j.baseline, j.began = j.bytes, time.Now()
	if e.phase(j, "downloading", "") != nil {
		return fetch.Fault("IO")
	}
	return nil
}

func (e *Engine) transfer(ctx context.Context, j *job, source ipc.Source, origin string, result probe.Result) *fetch.Failure {
	// File ownership spans retries, independently of the attempt scheduler.
	select {
	case e.files <- struct{}{}:
	case <-ctx.Done():
		return nil
	}
	defer func() { <-e.files }()
	part, err := e.partPath(&j.record, true)
	if err != nil {
		return fetch.Fault("IO")
	}
	file, err := openPart(j.record.SaveDir, part)
	if err != nil {
		return fetch.Fault("IO")
	}
	defer func() {
		if file != nil {
			file.Close()
		}
	}()
	if err := checkpoint.SyncDir(filepath.Dir(part)); err != nil {
		return fetch.Fault("IO")
	}
	if failure := e.prepare(ctx, j, file, result, resourceKey(j.record.Spec, source.URL)); failure != nil {
		return failure
	}

	var failure *fetch.Failure
	var pipeline *verify.Pipeline
	size := result.Size
	if result.Mode == "range" {
		pipeline = verify.Start(ctx, file)
		failure = e.ranges(ctx, j, source, origin, file, result, pipeline)
	} else {
		size, pipeline, failure = e.stream(ctx, j, source, origin, file, size)
	}
	if pipeline != nil {
		defer pipeline.Close()
	}
	if failure != nil || ctx.Err() != nil {
		return failure
	}
	if err := file.Sync(); err != nil {
		return fetch.Fault("IO")
	}

	j.mu.Lock()
	j.record.Size = size
	phaseErr := e.phase(j, "verifying", "")
	j.mu.Unlock()
	if phaseErr != nil {
		return fetch.Fault("IO")
	}
	// The file slot bounds the lifetime of the reader independently of HTTP
	// scheduling. Only the remaining contiguous tail needs hashing here.
	digest, err := pipeline.Finish(size)
	if ctx.Err() != nil {
		return nil
	}
	if err != nil {
		return fetch.Fault("IO")
	}
	if info, err := file.Stat(); err != nil || info.Size() != size {
		return fetch.Fault("IO")
	}
	if expected := j.record.Spec.ExpectedSHA256; expected != nil && digest != *expected {
		return fetch.Fault("HASH_MISMATCH")
	}
	err = file.Close()
	file = nil
	if err != nil {
		return fetch.Fault("IO")
	}
	return e.publish(ctx, j, digest)
}

func (e *Engine) stream(ctx context.Context, j *job, source ipc.Source, origin string, file *os.File, size int64) (int64, *verify.Pipeline, *fetch.Failure) {
	var received int64
	var pipeline *verify.Pipeline
	failure := e.retry(ctx, j.record.Spec.JobID, origin, func() *fetch.Failure {
		now := time.Now()
		j.mu.Lock()
		j.bytes, j.baseline, j.began = 0, 0, now
		j.mu.Unlock()
		tick := now
		var failure *fetch.Failure
		attempt, cancel := context.WithCancel(ctx)
		defer cancel()
		var emitErr error
		pipeline = verify.Start(ctx, file)
		var prefix int64
		received, failure = fetch.Stream(attempt, e.client, source, file, size, func(bytes int64) {
			if bytes-prefix >= fetch.ChunkSize {
				pipeline.Advance(bytes)
				prefix = bytes
			}
			now = time.Now()
			if now.Sub(tick) < progressInterval {
				return
			}
			tick = now
			j.mu.Lock()
			j.bytes = bytes
			if emitErr = e.emit(j, false); emitErr != nil {
				cancel()
			}
			j.mu.Unlock()
		})
		if failure != nil || emitErr != nil {
			// The next attempt truncates the file and starts at byte zero.
			pipeline.Close()
			pipeline = nil
		}
		if emitErr != nil {
			return fetch.Fault("IO")
		}
		return failure
	})
	if failure == nil && ctx.Err() == nil {
		j.mu.Lock()
		j.bytes = received
		j.mu.Unlock()
	}
	return received, pipeline, failure
}

func (e *Engine) publish(ctx context.Context, j *job, digest string) *fetch.Failure {
	j.mu.Lock()
	defer j.mu.Unlock()
	if ctx.Err() != nil {
		return nil
	}
	part, err := e.partPath(&j.record, false)
	if err != nil {
		return fetch.Fault("IO")
	}
	dir, err := destinationDir(j.record.SaveDir, j.record.Spec.RelativePath, true)
	if err != nil {
		return fetch.Fault("IO")
	}
	for collision := 0; collision < 10_000; collision++ {
		if ctx.Err() != nil {
			return nil
		}
		name := verify.Candidate(j.record.Spec.FileName, collision)
		dst := filepath.Join(dir, name)
		// Skip occupied names cheaply. The actual link/move is exclusive.
		if _, err := os.Lstat(dst); err == nil {
			continue
		} else if !errors.Is(err, fs.ErrNotExist) {
			return fetch.Fault("IO")
		}
		intent := j.record
		intent.Digest, intent.PublishName, intent.MovePending = digest, name, false
		if err := e.persist(j, &intent, nil); err != nil {
			return fetch.Fault("IO")
		}
		j.record = intent
		err := e.publishCandidate(&j.record, part, dst)
		if errors.Is(err, fs.ErrExist) {
			j.record.Digest, j.record.PublishName, j.record.MovePending = "", "", false
			continue
		}
		if err != nil || e.syncPublication(part, dir, j.record.MovePending) != nil {
			return fetch.Fault("IO")
		}
		if err := e.complete(j); err != nil {
			return fetch.Fault("IO")
		}
		return nil
	}
	return fetch.Fault("CONFLICT")
}

// Only install the completed copy after both publication and checkpoint sync.
// Until then the intent identifies the exact name to reconcile on retry.
func (e *Engine) complete(j *job) error {
	r := j.record
	r.Phase, r.Error, r.Published, r.MovePending = "completed", "", true, false
	r.FinishedAt = finishTime()
	r.Bitmap = nil
	if err := e.persist(j, &r, nil); err != nil {
		return err
	}
	j.record = r
	j.bytes = r.Size
	if r.Mode == "range" {
		j.committed = fetch.Count(r.Size)
	}
	e.remove(j) // Published makes interrupted cleanup idempotent on startup.
	return e.emit(j, true)
}
