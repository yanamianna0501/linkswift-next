package queue

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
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
	e.slots.priority(j.record.Spec.JobID, j.snapshot().Priority == ipc.High)
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		failure := e.run(ctx, j, source)
		cancel()
		j.lockWriter()
		defer j.mu.Unlock()
		var err error
		if j.discardPart {
			if err = e.invalidatePart(j); err == nil {
				j.discardPart = false
			} else {
				err = errors.Join(err, j.disk(func() error { return e.removePart(&j.record) }))
			}
		}
		stopping := j.stop
		switch {
		case err != nil:
		case stopping != "":
			err = e.stopJob(j, stopping)
		case e.ctx.Err() != nil || failure == nil:
		case failure.Code == "AUTH_EXPIRED":
			err = e.phase(j, "needs_source", failure.Code)
		case failure.Code == "HASH_MISMATCH":
			err = e.discard(j, "failed", failure.Code)
		default:
			err = e.phase(j, "failed", failure.Code)
		}
		// A cancel can supersede pause while the pause checkpoint syncs.
		for err == nil && j.stop != stopping {
			stopping = j.stop
			err = e.stopJob(j, stopping)
		}
		run.err = err
		run.snapshot = j.snapshot()
		j.result, j.cancel, j.stop = nil, nil, ""
		e.slots.priority(j.record.Spec.JobID, false)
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
	primary := source
	firstOrigin := origin
	endpoints := 1 + len(primary.Mirrors)
	rotations := 0
	var candidate *verifiedExisting
	for generation := 0; generation < maxGenerations; {
		j.lockWriter()
		if ctx.Err() != nil {
			j.mu.Unlock()
			return nil
		}
		var phaseErr error
		if j.record.Phase != "probing" {
			phaseErr = e.phase(j, "probing", "")
		}
		j.mu.Unlock()
		if phaseErr != nil {
			return fetch.LocalError(phaseErr)
		}

		// Verify at most once per run, before any HTTP or staging admission.
		spec := j.record.Spec
		if generation == 0 && rotations == 0 && spec.ConflictPolicy == ipc.Skip {
			candidate = e.verifyExisting(ctx, j)
			if candidate != nil && (spec.ExpectedBytes != nil || spec.ExpectedHash != nil || spec.ExpectedSHA256 != nil) {
				if done, f := e.skipExisting(ctx, j, candidate); done {
					return f
				}
				candidate = nil
			}
		}
		failure := e.probeAndTransfer(ctx, j, source, origin, candidate)
		if failure.CanFailover() && endpoints > 1 && ctx.Err() == nil {
			rotations++
			if rotations >= max(fetch.Attempts, endpoints) || !failure.Retry && rotations >= endpoints {
				return failure
			}
			// Drain all workers, then probe the replacement before reusing any
			// committed ranges. Validators and the resource key still apply.
			index := rotations % endpoints
			source, origin = primary, firstOrigin
			if index != 0 {
				source, origin, err = policy.Mirror(primary, primary.Mirrors[index-1])
				if err != nil {
					return fetch.Fault("DENIED")
				}
			} else if !sleepUntil(ctx, time.Now().Add(fetch.Backoff(rotations/endpoints, failure.After))) {
				return nil
			}
			continue
		}
		if failure == nil || failure.Code != "SOURCE_CHANGED" {
			return failure
		}
		generation++
		j.lockWriter()
		err := e.invalidatePart(j)
		j.mu.Unlock()
		if err != nil {
			return fetch.LocalError(err)
		}
	}
	return fetch.Fault("SOURCE_CHANGED")
}

func (e *Engine) probeAndTransfer(ctx context.Context, j *job, source ipc.Source, origin string, candidate *verifiedExisting) *fetch.Failure {
	for attempt := 1; ; attempt++ {
		release := e.slots.acquire(ctx, j.record.Spec.JobID, origin, e.files)
		if release == nil {
			return nil
		}
		spec := j.record.Spec
		result, f := probe.Get(ctx, e.client, source, spec.ExpectedBytes)
		if f == nil {
			defer e.slots.route(spec.JobID, origin, result.FinalURL)()
		}
		until := e.slots.retryAt(origin, f, attempt)
		if result.Body == nil {
			release()
		} else {
			// Keep the HTTP lease until the original body closes, including
			// cancellation and failures before the streaming loop starts.
			body := result.Body
			closeBody := sync.OnceFunc(func() {
				body.Close()
				release()
			})
			defer closeBody()
			result.Body = leasedBody{result.Body, closeBody}
		}
		if f == nil {
			if candidate != nil && candidate.info.Size() == result.Size {
				if done, failure := e.skipExisting(ctx, j, candidate); done {
					e.slots.releaseFile(e.files, origin)
					return failure
				}
			}
			return e.transferReserved(ctx, j, source, origin, result)
		}
		e.slots.releaseFile(e.files, origin)
		if len(source.Mirrors) > 0 || !f.Retry || attempt == fetch.Attempts || !sleepUntil(ctx, until) {
			return f
		}
	}
}

type leasedBody struct {
	io.Reader
	release func()
}

func (b leasedBody) Close() error {
	b.release()
	return nil
}

func sleepUntil(ctx context.Context, until time.Time) bool {
	timer := time.NewTimer(time.Until(until))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (e *Engine) retryStream(ctx context.Context, id, origin string, part *partLease, live bool, run func() *fetch.Failure) *fetch.Failure {
	for attempt := 1; ; attempt++ {
		var f *fetch.Failure
		var until time.Time
		try := func() {
			f = run()
			until = e.slots.retryAt(origin, f, attempt)
		}
		if live && attempt == 1 {
			try()
		} else {
			e.slots.do(ctx, id, origin, try)
		}
		if f == nil || !f.Retry || ctx.Err() != nil || part != nil && part.rotate || attempt == fetch.Attempts {
			return f
		}
		if err := e.backoff(ctx, part, until); err != nil {
			return fetch.LocalError(err)
		}
	}
}

const longBackoff = 500 * time.Millisecond

type partLease struct {
	file       *os.File
	dir, path  string
	id, origin string
	pipeline   *verify.Pipeline
	saved      verify.HashState
	held       bool
	changed    bool
	rotate     bool
}

// Only the coordinator calls backoff, after every writer has drained.
// A long wait also joins the reader before giving up file capacity.
func (e *Engine) backoff(ctx context.Context, p *partLease, until time.Time) error {
	if p == nil || p.path == "" || time.Until(until) < longBackoff {
		sleepUntil(ctx, until)
		return ctx.Err()
	}
	// Include any change during the final prefix read in the identity check.
	info, err := p.file.Stat()
	if err != nil {
		return err
	}
	var saved verify.HashState
	if p.pipeline != nil {
		saved = p.pipeline.Suspend()
		p.pipeline = nil
	}
	if err := p.file.Close(); err != nil {
		return err
	}
	p.file = nil
	p.held = false
	e.slots.releaseFile(e.files, p.origin)
	if !sleepUntil(ctx, until) {
		return ctx.Err()
	}
	// Rejoin probe admission so an extended cooldown or a full origin
	// cannot tie up global file slots. Reopen without holding an HTTP slot.
	release := e.slots.acquire(ctx, p.id, p.origin, e.files)
	if release == nil {
		return ctx.Err()
	}
	release()
	p.held = true
	file, err := openPart(p.dir, p.path, true)
	if err != nil {
		p.changed = true
		return err
	}
	p.file = file
	err = checkPrivateFile(info, file)
	p.changed = err != nil
	if err == nil {
		p.saved = saved
	}
	return err
}

func checkPrivateFile(before os.FileInfo, file *os.File) error {
	after, err := file.Stat()
	if err != nil {
		return err
	}
	if !unchangedSource(before, after) {
		return errors.New("staging file metadata changed")
	}
	links, err := linkCount(file, after)
	if err != nil {
		return err
	}
	if links != 1 {
		return errSharedPart
	}
	return compareIdentity(before, after)
}

func matchIdentity(before os.FileInfo, stat func() (os.FileInfo, error)) error {
	after, err := stat()
	if err != nil {
		return err
	}
	return compareIdentity(before, after)
}

func compareIdentity(before, after os.FileInfo) error {
	if !after.Mode().IsRegular() || !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return errors.New("staging file changed")
	}
	return nil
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

// Caller holds j.mu. Invalidate durable bits before truncating or replacing staging.
func (e *Engine) invalidatePart(j *job) error {
	r := j.record
	r.Generation++
	clearRecord(&r)
	r.Mode, r.Size, r.Phase, r.Error = "unknown", -1, "probing", ""
	// The old inode must not be reused if removal is interrupted.
	if err := e.persist(j, &r, nil); err != nil {
		return err
	}
	err := j.disk(func() error { return e.removePart(&r) })
	j.record = r
	j.resetProgress()
	if err != nil {
		return err
	}
	return e.emit(j, true)
}

func (e *Engine) prepare(ctx context.Context, j *job, file *os.File, result probe.Result, key string) *fetch.Failure {
	info, err := file.Stat()
	if err != nil {
		return fetch.LocalError(err)
	}
	j.lockWriter()
	defer j.mu.Unlock()
	if ctx.Err() != nil {
		return fetch.Fault("IO")
	}
	sameResource := j.record.Spec.ExpectedSHA256 != nil || j.record.Spec.ExpectedHash != nil || (key != "" && key == j.record.ResourceKey)
	sameDate := j.record.LastModified == "" || result.LastModified == "" || j.record.LastModified == result.LastModified
	resume := !j.discardPart && sameResource && sameDate && j.record.Mode == "range" && result.Mode == "range" &&
		fetch.EntityTag(result.ETag) && result.ETag == j.record.ETag &&
		result.Size == j.record.Size && info.Size() == result.Size
	r := j.record
	// Only verified data in the same open staging file earns disk credit.
	// A fresh part was checked before openPart could replace an old inode.
	if len(r.Bitmap) != 0 {
		if err := j.disk(func() error {
			var trusted int64
			if resume {
				var err error
				r, trusted, err = r.Verified(ctx, file)
				if err != nil {
					return err
				}
				if err := checkPrivateFile(info, file); err != nil {
					return err
				}
			}
			return checkSpace(file.Name(), result.Size, allocatedBytes(info, trusted))
		}); err != nil {
			return fetch.LocalError(err)
		}
	}
	var tombstone *checkpoint.Record
	// Keep the previous snapshot visible throughout preparation. If a
	// truncate or the final save fails, install only the durable reset.
	preparationFailed := func(err error) *fetch.Failure {
		if tombstone != nil {
			j.record = *tombstone
			j.resetProgress()
		}
		return fetch.LocalError(err)
	}
	if !resume {
		// Commit a tombstone first if an older bitmap could otherwise be
		// replayed against a truncated inode after a crash.
		if len(r.Bitmap) != 0 {
			r.Generation++
			clearRecord(&r)
			r.Mode, r.Size, r.Phase, r.Error = "unknown", -1, "probing", ""
			if err := e.persist(j, &r, nil); err != nil {
				return fetch.LocalError(err)
			}
			reset := r
			tombstone = &reset
		} else {
			clearRecord(&r)
		}
		var length int64
		if result.Mode == "range" {
			length = result.Size
		}
		if err := j.disk(func() error { return file.Truncate(length) }); err != nil {
			return preparationFailed(err)
		}
	}
	r.Mode, r.Size, r.Phase, r.Error = result.Mode, result.Size, "downloading", ""
	if fetch.EntityTag(result.ETag) {
		r.ETag = result.ETag
	}
	r.ResourceKey = key
	if result.LastModified != "" {
		r.LastModified = result.LastModified
	}
	if err := e.persist(j, &r, nil); err != nil {
		return preparationFailed(err)
	}
	j.record = r
	j.discardPart = false
	j.resetProgress()
	j.recount()
	j.baseline, j.began = j.bytes, time.Now()
	if err := e.emit(j, true); err != nil {
		return fetch.LocalError(err)
	}
	return nil
}

func (e *Engine) transferReserved(ctx context.Context, j *job, source ipc.Source, origin string, result probe.Result) *fetch.Failure {
	lease := &partLease{id: j.record.Spec.JobID, origin: origin, dir: j.record.SaveDir, held: true, rotate: len(source.Mirrors) > 0}
	defer func() {
		if lease.changed {
			j.lockWriter()
			j.discardPart = true
			j.mu.Unlock()
		}
		if lease.pipeline != nil {
			lease.pipeline.Close()
		}
		if lease.file != nil {
			lease.file.Close()
		}
		if lease.held {
			e.slots.releaseFile(e.files, origin)
		}
	}()
	if ctx.Err() != nil {
		return nil
	}
	part, err := e.partPath(&j.record, true)
	if err != nil {
		return fetch.LocalError(err)
	}
	var file *os.File
	if len(j.record.Bitmap) != 0 {
		file, err = openPart(j.record.SaveDir, part, true)
		if errors.Is(err, errSharedPart) || errors.Is(err, fs.ErrNotExist) {
			j.lockWriter()
			err = e.invalidatePart(j)
			j.mu.Unlock()
		}
		if err != nil {
			return fetch.LocalError(err)
		}
	}
	if file == nil {
		if err := checkSpace(part, result.Size, 0); err != nil {
			return fetch.LocalError(err)
		}
		file, err = openPart(j.record.SaveDir, part, false)
		if err != nil {
			return fetch.LocalError(err)
		}
	}
	lease.file, lease.path = file, part
	if len(j.record.Bitmap) == 0 {
		if err := checkpoint.SyncDir(filepath.Dir(part)); err != nil {
			return fetch.LocalError(err)
		}
	}
	finalURL := result.FinalURL
	if finalURL == "" {
		finalURL = source.URL
	}
	if failure := e.prepare(ctx, j, file, result, resourceKey(j.record.Spec, finalURL)); failure != nil {
		return failure
	}

	var failure *fetch.Failure
	size := result.Size
	if result.Mode == "range" {
		// A resumed probe may omit a previously observed validator.
		result.LastModified = j.record.LastModified
		lease.pipeline = verify.StartHash(ctx, file, j.record.Spec.ExpectedHash)
		failure = e.ranges(ctx, j, source, origin, lease, result, rangeWindow{limit: jobLimit})
	} else {
		size, lease.pipeline, failure = e.stream(ctx, j, source, origin, lease, size, result.Body)
	}
	if failure != nil || ctx.Err() != nil {
		return failure
	}
	file = lease.file
	// Nonempty ranges have already synced every write before marking it.
	if result.Mode != "range" || size == 0 {
		if err := file.Sync(); err != nil {
			return fetch.LocalError(err)
		}
	}
	before, err := file.Stat()
	if err != nil || before.Size() != size {
		return fetch.Fault("IO")
	}
	j.lockWriter()
	r := j.record
	r.Size, r.Phase = size, "verifying"
	phaseErr := e.transition(j, r, false)
	j.mu.Unlock()
	if phaseErr != nil {
		return fetch.LocalError(phaseErr)
	}
	// The file slot bounds the lifetime of the reader independently of HTTP
	// scheduling. Only the remaining contiguous tail needs hashing here.
	digest, err := lease.pipeline.Finish(size)
	if ctx.Err() != nil {
		return nil
	}
	if errors.Is(err, verify.ErrMismatch) {
		return fetch.Fault("HASH_MISMATCH")
	}
	if err != nil {
		return fetch.LocalError(err)
	}
	if checkPrivateFile(before, file) != nil {
		lease.changed = true
		return fetch.Fault("IO")
	}
	if expected := j.record.Spec.ExpectedSHA256; expected != nil && digest != *expected {
		return fetch.Fault("HASH_MISMATCH")
	}
	return e.publishVerified(ctx, j, digest, file, before)
}

func (e *Engine) stream(ctx context.Context, j *job, source ipc.Source, origin string, part *partLease, size int64, body io.ReadCloser) (int64, *verify.Pipeline, *fetch.Failure) {
	var received int64
	var pipeline *verify.Pipeline
	failure := e.retryStream(ctx, j.record.Spec.JobID, origin, part, body != nil, func() *fetch.Failure {
		file := part.file
		now := time.Now()
		j.lockWriter()
		j.bytes, j.baseline, j.began = 0, 0, now
		j.mu.Unlock()
		tick := now
		var failure *fetch.Failure
		attempt, cancel := context.WithCancel(ctx)
		defer cancel()
		var emitErr error
		pipeline = verify.StartHash(ctx, file, j.record.Spec.ExpectedHash)
		var prefix int64
		progress := func(bytes int64) {
			if bytes-prefix >= fetch.ChunkSize {
				pipeline.Advance(bytes)
				prefix = bytes
			}
			now = time.Now()
			if now.Sub(tick) < progressInterval {
				return
			}
			tick = now
			j.lockWriter()
			j.bytes = bytes
			if emitErr = e.emit(j, false); emitErr != nil {
				cancel()
			}
			j.mu.Unlock()
		}
		if body != nil {
			received, failure = fetch.StreamBody(attempt, file, body, size, progress)
			body.Close()
			body = nil
		} else {
			received, failure = fetch.Stream(attempt, e.client, source, file, size, progress)
		}
		if failure != nil || emitErr != nil {
			// The next attempt truncates the file and starts at byte zero.
			pipeline.Close()
			pipeline = nil
		}
		if emitErr != nil {
			return fetch.LocalError(emitErr)
		}
		return failure
	})
	if failure == nil && ctx.Err() == nil {
		j.lockWriter()
		j.bytes = received
		j.mu.Unlock()
	}
	return received, pipeline, failure
}

func (e *Engine) publishVerified(ctx context.Context, j *job, digest string, file *os.File, verified os.FileInfo) *fetch.Failure {
	if ctx.Err() != nil {
		return nil
	}
	part, err := e.partPath(&j.record, false)
	if err != nil {
		return fetch.LocalError(err)
	}
	dir, err := destinationDir(j.record.SaveDir, j.record.Spec.RelativePath, true)
	if err != nil {
		return fetch.LocalError(err)
	}
	pins, err := pinPublication(j.record.SaveDir, part, dir, verified)
	if err != nil {
		return fetch.LocalError(err)
	}
	defer pins.close()
	pins.file = file
	if err := matchIdentity(verified, file.Stat); err != nil {
		return fetch.LocalError(err)
	}
	// Windows opens the same identity with DELETE access for the rename.
	if runtime.GOOS == "windows" {
		if err := file.Close(); err != nil {
			return fetch.LocalError(err)
		}
	}
	j.lockWriter()
	defer j.mu.Unlock()
	for collision := 0; collision < 10000; {
		intent := j.record
		err := j.disk(func() error {
			for collision < 10000 {
				if err := ctx.Err(); err != nil {
					return err
				}
				name := verify.Candidate(intent.Spec.FileName, collision)
				collision++
				if entry, err := pins.root.Lstat(filepath.Join(pins.to, name)); err == nil {
					if intent.Spec.ConflictPolicy != ipc.Overwrite {
						continue
					}
					if !entry.Mode().IsRegular() {
						return fs.ErrExist
					}
				} else if !errors.Is(err, fs.ErrNotExist) {
					return err
				}
				intent.Digest, intent.PublishName, intent.MovePending = digest, name, intent.Spec.ConflictPolicy == ipc.Overwrite
				return nil
			}
			return fs.ErrExist
		})
		if ctx.Err() != nil || j.stop != "" {
			return nil
		}
		if errors.Is(err, fs.ErrExist) {
			return fetch.Fault("CONFLICT")
		}
		if err == nil {
			err = e.persist(j, &intent, nil)
		}
		if err != nil {
			return fetch.LocalError(err)
		}
		if ctx.Err() != nil || j.stop != "" {
			// The intent is durable but no link has been attempted. Retain
			// its sequence reservation when the control commits its next state.
			j.record.SequenceEnd = intent.SequenceEnd
			return nil
		}
		j.record = intent
		dst := filepath.Join(dir, intent.PublishName)
		err = j.disk(func() error {
			if err := pins.commit(ctx, e, &intent, dst); err != nil {
				return err
			}
			if err := e.syncPublication(part, dir, intent.MovePending); err != nil {
				return err
			}
			return pins.checkTarget(intent.PublishName)
		})
		j.record = intent
		if errors.Is(err, fs.ErrExist) && intent.Spec.ConflictPolicy != ipc.Overwrite {
			cleared := intent
			cleared.Digest, cleared.PublishName, cleared.MovePending = "", "", false
			if err := e.persist(j, &cleared, nil); err != nil {
				return fetch.LocalError(err)
			}
			j.record = cleared
			continue
		}
		if err == nil {
			err = e.complete(j)
		}
		if err != nil {
			return fetch.LocalError(err)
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
	r.ClearChunks()
	if err := e.persist(j, &r, nil); err != nil {
		return err
	}
	// Published makes interrupted cleanup idempotent on startup.
	_ = j.disk(func() error { return e.removePart(&r) })
	j.record = r
	j.bytes = r.Size
	if r.Mode == "range" {
		j.committed = fetch.Count(r.Size)
	}
	return e.emit(j, true)
}
