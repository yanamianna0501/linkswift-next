// Package queue owns job lifecycles, scheduling, and progress subscriptions.
package queue

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
	"github.com/linkswift/linkswift-next/engine/internal/reveal"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

const (
	progressInterval = 250 * time.Millisecond
	sequenceBlock    = ipc.UInt(1 << 20)
)

type Engine struct {
	// mu guards registry and sessions only. Never wait for a job lock or
	// perform filesystem operations with mu held. Lock order is job -> engine.
	files           chan struct{}
	unavailable     map[string]error
	pending         map[string]chan struct{}
	history         []string
	pruning         bool
	accepting       bool
	historyErr      error
	pruneMu         sync.Mutex
	syncPublication func(string, string, bool) error
	saveConfig      func(ipc.EngineConfig) error
	save            func(*checkpoint.Record, *os.File) error
	mu              sync.Mutex
	ctx             context.Context
	cancel          context.CancelFunc
	wg              sync.WaitGroup
	client          *http.Client
	access          policy.Access
	configMu        sync.Mutex
	config          ipc.EngineConfig
	version         string
	revealRunner    reveal.Runner
	slots           *scheduler
	store           *checkpoint.Store
	output          string
	stateKey        string
	linkFile        func(string, string) error
	jobs            map[string]*job
	sessions        map[*Session]struct{}

	stateRoot, stagingRoot protectedDir
}

type runResult struct {
	done     chan struct{}
	snapshot ipc.Snapshot
	err      error
}

type job struct {
	mu          sync.Mutex
	result      *runResult
	unreserved  bool
	discardPart bool
	finishing   bool
	lazySeq     bool
	// A single writer owns the checkpoint until it installs the result.
	// Readers keep using the previous durable state while the channel is open.
	writing      chan struct{}
	pruned       bool
	record       checkpoint.Record
	seq          ipc.UInt
	bytes        int64
	committed    int64
	baseline     int64
	began        time.Time
	lastProgress time.Time
	attempts     map[int64]int64
	inFlight     map[int64]bool
	cancel       context.CancelFunc
	stop         string
}

func Open(stateDir, downloadDir string) (*Engine, error) {
	return OpenContext(context.Background(), stateDir, downloadDir)
}

func OpenContext(parent context.Context, stateDir, downloadDir string) (*Engine, error) {
	return OpenVersion(parent, stateDir, downloadDir, "0.1.2")
}

func OpenVersion(parent context.Context, stateDir, downloadDir, version string) (*Engine, error) {
	return OpenWithAccess(parent, stateDir, downloadDir, version, policy.Access{})
}

func OpenWithAccess(parent context.Context, stateDir, downloadDir, version string, access policy.Access) (*Engine, error) {
	stateDir, err := filepath.Abs(stateDir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		return nil, err
	}
	state, err := protectDir(stateDir)
	if err != nil {
		return nil, err
	}
	if inStaging(state.path) {
		return nil, errReserved
	}
	// Pin the store to the resolved path too, so retargeting a CLI symlink
	// cannot redirect later checkpoint or config writes.
	store, err := checkpoint.Open(state.path)
	if err != nil {
		return nil, err
	}
	e, err := open(parent, store, state, downloadDir, access)
	if err != nil {
		store.Close()
	} else {
		e.version = version
	}
	return e, err
}

func open(parent context.Context, store *checkpoint.Store, state protectedDir, output string, access policy.Access) (*Engine, error) {
	// Keep independent state roots isolated when they share a Downloads folder.
	key := sha256.Sum256([]byte(state.path))
	output, err := filepath.Abs(output)
	if err != nil {
		return nil, err
	}
	unavailable := make(map[string]error)
	records, err := store.LoadReporting(func(id string, err error) { unavailable[id] = err })
	if err != nil {
		return nil, err
	}
	e := &Engine{
		stateRoot: state, access: access,
		unavailable: unavailable, pending: make(map[string]chan struct{}), files: make(chan struct{}, maxGlobalLimit),
		syncPublication: syncPublication, save: store.Save, saveConfig: store.SaveConfig,
		client: access.Client(), slots: newScheduler(), store: store,
		stateKey: hex.EncodeToString(key[:16]), jobs: make(map[string]*job), sessions: make(map[*Session]struct{}),
	}
	if err := e.checkDestination(output); err != nil {
		return nil, err
	}
	e.output, err = resolveSaveDir(output)
	if err != nil {
		return nil, err
	}
	e.config, err = store.LoadConfig()
	if err != nil {
		return nil, err
	}
	if err = policy.Configure(e.client, e.config); err != nil {
		return nil, err
	}
	e.slots.configure(policy.Preset(e.config.ConcurrencyPreset))
	if _, err := e.stagingDir(e.output, true); err != nil {
		return nil, err
	}
	e.stagingRoot, err = protectDir(filepath.Join(e.output, partsDirectory))
	if err != nil {
		return nil, err
	}
	e.ctx, e.cancel = context.WithCancel(parent)
	for _, r := range records {
		if e.ctx.Err() != nil {
			e.cancel()
			return nil, e.ctx.Err()
		}
		if err := e.recover(r); err != nil {
			e.unavailable[r.Spec.JobID] = err
			continue
		}
		e.remember(e.jobs[r.Spec.JobID])
	}
	if err := e.ctx.Err(); err != nil {
		e.cancel()
		return nil, err
	}
	e.restoreHistory()
	e.accepting = true
	return e, nil
}

func newJob(r checkpoint.Record, seq ipc.UInt) *job {
	j := &job{record: r, seq: seq}
	j.resetAttempts()
	return j
}

func (j *job) resetAttempts() {
	j.inFlight = make(map[int64]bool)
	j.attempts = make(map[int64]int64)
}

func (e *Engine) recover(r checkpoint.Record) error {
	recovered := r
	if recovered.SaveDir == "" {
		// Legacy checkpoints used the host download directory for staging and publishing.
		recovered.SaveDir = e.output
	}
	if err := e.checkSpec(recovered.SaveDir, recovered.Spec); err != nil {
		return err
	}
	if _, err := checkedSubdirs(recovered.SaveDir, nil, false); err != nil {
		return err
	}
	if !r.Published && r.PublishName != "" {
		published, err := e.recoverPublication(e.ctx, &recovered)
		if err != nil {
			return err
		}
		if published {
			recovered.FinishedAt = finishTime()
			recovered.Published, recovered.Phase, recovered.Error = true, "completed", ""
		} else {
			recovered.Phase, recovered.Error = "needs_source", ""
		}
	}
	switch recovered.Phase {
	case "completed", "canceled", "paused", "needs_source", "failed":
	default:
		recovered.Phase, recovered.Error = "needs_source", ""
	}
	if recovered.Published {
		recovered.ClearChunks()
	} else {
		recovered.PublishName, recovered.Digest = "", ""
	}
	recovered.MovePending = false
	if recovered.Phase == "canceled" || recovered.Error == "HASH_MISMATCH" {
		if err := e.removePart(&recovered); err != nil {
			return err
		}
		recovered.ClearChunks()
	}
	// An unchanged record has no new observable sequence until its first RPC.
	seq := recovered.SequenceEnd
	changed := recovered.SaveDir != r.SaveDir || recovered.Phase != r.Phase ||
		recovered.PublishName != r.PublishName || len(recovered.Bitmap) != len(r.Bitmap)
	if changed {
		if err := reserve(&recovered); err != nil {
			return err
		}
		if err := e.save(&recovered, nil); err != nil {
			return err
		}
		seq++
	}
	if recovered.Published {
		if err := e.removePart(&recovered); err != nil {
			return err
		}
	}
	j := newJob(recovered, seq)
	j.lazySeq = !changed
	j.recount()
	e.jobs[r.Spec.JobID] = j
	return nil
}

func (j *job) recount() {
	if j.record.Published {
		j.bytes = j.record.Size
		if j.record.Mode == "range" {
			j.committed = fetch.Count(j.record.Size)
		}
		return
	}
	if j.record.Mode == "stream" {
		return
	}
	// Visit only the recorded prefix; the object size may be much larger.
	count := min(fetch.Count(j.record.Size), int64(len(j.record.Bitmap))*8)
	for i := int64(0); i < count; i++ {
		if j.record.Has(i) {
			j.committed++
			start, end := fetch.Bounds(i, j.record.Size)
			j.bytes += end - start + 1
		}
	}
}

func (e *Engine) Close() error {
	e.mu.Lock()
	e.cancel()
	e.mu.Unlock()
	e.wg.Wait()
	e.client.CloseIdleConnections()
	return errors.Join(e.historyErr, e.store.Close())
}

func (j *job) snapshot() ipc.Snapshot {
	r := &j.record
	s := ipc.Snapshot{
		JobID: r.Spec.JobID, Seq: j.seq, Phase: r.Phase, Mode: r.Mode, CommittedBytes: ipc.UInt(j.bytes),
		SaveDir: r.SaveDir, RelativePath: r.Spec.RelativePath,
		Priority: r.Priority, ConflictPolicy: r.Spec.ConflictPolicy, SkippedExisting: r.SkippedExisting,
	}
	if s.Priority == "" {
		s.Priority = r.Spec.Priority
	}
	if r.Size >= 0 {
		total := ipc.UInt(r.Size)
		s.TotalBytes = &total
	}
	if r.Mode == "range" {
		n := int64(len(j.inFlight))
		s.ChunkCounts = ipc.ChunkCounts{
			Pending: fetch.Count(r.Size) - n - j.committed, InFlight: n, Committed: j.committed,
		}
	}
	if r.Digest != "" && r.Phase == "completed" {
		digest := r.Digest
		s.SHA256 = &digest
		s.VerifiedHash = r.Spec.ExpectedHash
	}
	if r.Error != "" {
		code := r.Error
		s.Error = &code
	}
	if r.Phase == "downloading" && j.bytes > j.baseline {
		s.BytesPerSecond = float64(j.bytes-j.baseline) / max(0.001, time.Since(j.began).Seconds())
		if r.Size >= j.bytes {
			eta := float64(r.Size-j.bytes) / s.BytesPerSecond
			s.ETASeconds = &eta
		}
	}
	return s
}

func (j *job) chunks(from int64, limit int) ([]ipc.Chunk, *int64) {
	result := make([]ipc.Chunk, 0, limit)
	if j.record.Mode != "range" {
		return result, nil
	}
	count := fetch.Count(j.record.Size)
	for index := from; index < count && len(result) < limit; index++ {
		start, end := fetch.Bounds(index, j.record.Size)
		chunk := ipc.Chunk{Index: index, Start: ipc.UInt(start), End: ipc.UInt(end), Attempts: j.attempts[index]}
		switch {
		case j.record.Published || j.record.Has(index):
			chunk.State, chunk.Attempts = "committed", max(1, chunk.Attempts)
		case j.inFlight[index]:
			chunk.State, chunk.Attempts = "in_flight", max(1, chunk.Attempts)
		default:
			chunk.State = "pending"
		}
		result = append(result, chunk)
	}
	if next := from + int64(len(result)); next < count {
		return result, &next
	}
	return result, nil
}

func reserve(r *checkpoint.Record) error {
	const maxSeq = ipc.UInt(1<<63 - 1)
	if r.SequenceEnd == maxSeq {
		return errors.New("sequence exhausted")
	}
	r.SequenceEnd += min(sequenceBlock, maxSeq-r.SequenceEnd)
	return nil
}

// Serialize coordinator writes with live priority changes. Pause and cancel
// still signal the coordinator without waiting on checkpoint I/O.
func (j *job) lockWriter() {
	j.mu.Lock()
	j.waitWriter()
}

func (j *job) waitWriter() {
	for j.writing != nil {
		done := j.writing
		j.mu.Unlock()
		<-done
		j.mu.Lock()
	}
}

// disk lends the job's single writer token to fn. Called with j.mu held.
// The owner installs its result or handles failure before releasing j.mu.
func (j *job) disk(fn func() error) error {
	j.waitWriter()
	j.writing = make(chan struct{})
	j.mu.Unlock()
	defer func() {
		j.mu.Lock()
		close(j.writing)
		j.writing = nil
	}()
	return fn()
}

// persist is called with j.mu held and a private record. Bitmap slices are
// immutable once installed. Store.Save syncs part before publishing any bits.
func (e *Engine) persist(j *job, r *checkpoint.Record, part *os.File, chunks ...checkpoint.Chunk) error {
	if j.seq == r.SequenceEnd {
		if err := reserve(r); err != nil {
			return err
		}
	}
	return j.disk(func() error {
		if len(chunks) != 0 {
			*r = r.WithChunks(chunks)
		}
		return e.save(r, part)
	})
}

func (e *Engine) observe(j *job) string {
	r := j.record
	if err := e.persist(j, &r, nil); err != nil {
		return fetch.LocalError(err).Code
	}
	j.record.SequenceEnd = r.SequenceEnd
	j.seq++
	j.lazySeq, j.unreserved = false, false
	return ""
}

func (e *Engine) emit(j *job, force bool) error {
	now := time.Now()
	if !force && now.Sub(j.lastProgress) < progressInterval {
		return nil
	}
	if j.seq == j.record.SequenceEnd {
		r := j.record
		if err := e.persist(j, &r, nil); err != nil {
			j.unreserved = true
			return err
		}
		j.record.SequenceEnd = r.SequenceEnd
	}
	j.lazySeq, j.unreserved = false, false
	j.lastProgress = now
	j.seq++
	event := ipc.Event{V: 1, Event: "progress", Snapshot: j.snapshot()}
	e.mu.Lock()
	defer e.mu.Unlock()
	for session := range e.sessions {
		if after, found := session.jobs[j.record.Spec.JobID]; found && j.seq > after {
			session.send(event)
			session.jobs[j.record.Spec.JobID] = j.seq
		}
	}
	return nil
}

func (e *Engine) phase(j *job, next, code string) error {
	r := j.record
	r.Phase, r.Error = next, code
	return e.transition(j, r, false)
}

// transition installs metadata, counters and sequence together only after
// the private snapshot is durable.
func (e *Engine) transition(j *job, r checkpoint.Record, reset bool) error {
	if err := e.persist(j, &r, nil); err != nil {
		j.unreserved = j.seq == j.record.SequenceEnd
		return err
	}
	j.record = r
	if reset {
		j.resetProgress()
	}
	j.unreserved = false
	return e.emit(j, true)
}

type Session struct {
	engine *Engine
	send   func(ipc.Envelope)
	jobs   map[string]ipc.UInt
	closed bool
}

// NewSession's send function must enqueue promptly. Serial transports can
// therefore order the subscribe reply before all subsequent events.
func (e *Engine) NewSession(send func(ipc.Envelope)) *Session {
	return &Session{engine: e, send: send, jobs: make(map[string]ipc.UInt)}
}

func (s *Session) Close() {
	e := s.engine
	e.mu.Lock()
	defer e.mu.Unlock()
	s.closed = true
	delete(e.sessions, s)
}

func (s *Session) Handle(req ipc.Request) { s.HandleContext(s.engine.ctx, req) }

func (s *Session) HandleContext(ctx context.Context, req ipc.Request) {
	e := s.engine
	e.mu.Lock()
	if s.closed {
		e.mu.Unlock()
		return
	}
	if e.ctx.Err() != nil {
		s.send(ipc.Reply{V: 1, ID: req.ID, Error: "CONFLICT"})
		e.mu.Unlock()
		return
	}
	// Close waits for RPCs admitted before cancellation, including submits
	// which may still start a worker after releasing the registry lock.
	e.wg.Add(1)
	defer e.wg.Done()
	j := e.jobs[req.JobID]
	unavailable := e.unavailable[req.JobID]
	e.mu.Unlock()

	reply := ipc.Reply{V: 1, ID: req.ID}
	var code string
	handled := e.command(ctx, req, &reply)
	if handled {
		code = reply.Error
	} else if req.Op == "submit" {
		j, code = e.submit(*req.Spec, *req.Source)
	} else if unavailable != nil {
		code = "IO"
	} else if j == nil {
		code = "NOT_FOUND"
	}
	if !handled && code == "" {
		j.mu.Lock()
		defer j.mu.Unlock()
		if req.Op == "set_priority" || j.unreserved || j.lazySeq || j.result == nil && (req.Op == "resume" || req.Op == "pause" || req.Op == "cancel") {
			j.waitWriter()
		}
		if j.pruned {
			code = "NOT_FOUND"
		} else if j.unreserved {
			code = e.observe(j)
		}
		switch {
		case code != "":
		case req.Op == "set_priority":
			code = e.setPriority(j, req.Priority)
		case req.Op == "reveal_in_folder":
			reply.Revealed, code = e.reveal(ctx, j)
		case req.Op == "chunks":
			if req.From < 0 || req.Limit < 1 || req.Limit > 256 {
				code = "INVALID"
				break
			}
			reply.Chunks, reply.Next = j.chunks(req.From, req.Limit)
			if !reply.ValidPage(req.From, req.Limit) {
				reply.Chunks, reply.Next, code = nil, nil, "INVALID"
			}
		case req.Op == "pause" || req.Op == "cancel":
			reply.Snapshot, code = e.control(j, req.Op)
		case req.Op == "resume":
			code = e.resumeContext(ctx, j, *req.Source)
		case req.Op == "get" || req.Op == "submit" || req.Op == "subscribe":
		default:
			code = "INVALID"
		}
		if code == "" && reply.Snapshot == nil && req.Op != "chunks" && req.Op != "reveal_in_folder" {
			// A mutation already reserved its sequence with the transition.
			// Pure reads reserve once, immediately before exposing the snapshot.
			if j.lazySeq {
				code = e.observe(j)
			}
			if code == "" {
				snapshot := j.snapshot()
				reply.Snapshot = &snapshot
			}
		}
	}
	reply.OK, reply.Error = code == "", code
	e.mu.Lock()
	defer e.mu.Unlock()
	if s.closed {
		return
	}
	s.send(reply)
	if reply.OK && req.Op == "subscribe" && e.jobs[req.JobID] == j {
		s.jobs[req.JobID] = max(req.AfterSeq, j.seq)
		e.sessions[s] = struct{}{}
	}
}

func (e *Engine) resume(j *job, source ipc.Source) string {
	return e.resumeContext(e.ctx, j, source)
}

func (e *Engine) resumeContext(ctx context.Context, j *job, source ipc.Source) string {
	phase := j.record.Phase
	if j.result != nil || (phase != "paused" && phase != "needs_source" && phase != "failed") {
		return "CONFLICT"
	}
	if !ipc.ValidMirrors(source.Mirrors) || !verify.Supports(j.record.Spec.ExpectedHash) {
		return "INVALID"
	}
	if err := e.access.CheckSource(source); err != nil {
		return "DENIED"
	}
	r := j.record
	reset := false
	if j.record.PublishName != "" {
		// Never reopen a part which could already be linked to a final file.
		var published bool
		err := j.disk(func() error {
			var err error
			recovery, cancel := context.WithCancel(ctx)
			defer cancel()
			stop := context.AfterFunc(e.ctx, cancel)
			defer stop()
			published, err = e.recoverPublication(recovery, &r)
			return err
		})
		if err != nil {
			return fetch.LocalError(err).Code
		}
		if published {
			if err := e.complete(j); err != nil {
				return fetch.LocalError(err).Code
			}
			e.remember(j)
			return ""
		}
		reset = len(r.Bitmap) == 0
		if reset {
			clearRecord(&r)
		}
		r.PublishName, r.Digest, r.MovePending = "", "", false
	}
	r.Phase, r.Error = "queued", ""
	if err := e.transition(j, r, reset); err != nil {
		return fetch.LocalError(err).Code
	}
	e.start(j, source)
	return ""
}

func (e *Engine) submit(spec ipc.Spec, source ipc.Source) (*job, string) {
	if !ipc.ValidMirrors(source.Mirrors) || !spec.ValidOptions() || !verify.Supports(spec.ExpectedHash) || !ipc.ValidBasename(spec.FileName) ||
		(spec.SaveDir != "" && (!ipc.ValidSaveDir(spec.SaveDir) || !filepath.IsAbs(spec.SaveDir))) ||
		(spec.RelativePath != "" && !ipc.ValidRelativePath(spec.RelativePath)) {
		return nil, "INVALID"
	}
	if err := e.access.CheckSource(source); err != nil {
		return nil, "DENIED"
	}
	// Serialize only submissions for this ID while creating directories.
	for {
		e.mu.Lock()
		if e.unavailable[spec.JobID] != nil {
			e.mu.Unlock()
			return nil, "IO"
		}
		if existing := e.jobs[spec.JobID]; existing != nil {
			e.mu.Unlock()
			existing.mu.Lock()
			defer existing.mu.Unlock()
			if reflect.DeepEqual(existing.record.Spec, spec) {
				return existing, ""
			}
			return nil, "CONFLICT"
		}
		if wait := e.pending[spec.JobID]; wait != nil {
			e.mu.Unlock()
			<-wait
			continue
		}
		wait := make(chan struct{})
		e.pending[spec.JobID] = wait
		e.mu.Unlock()
		defer func() {
			e.mu.Lock()
			delete(e.pending, spec.JobID)
			close(wait)
			e.mu.Unlock()
		}()
		break
	}
	saveDir := e.output
	if spec.SaveDir != "" {
		saveDir = spec.SaveDir
	}
	if err := e.checkSpec(saveDir, spec); err != nil {
		if errors.Is(err, errReserved) {
			return nil, "DENIED"
		}
		return nil, fetch.LocalError(err).Code
	}
	if spec.SaveDir != "" {
		var err error
		saveDir, err = resolveSaveDir(spec.SaveDir)
		if err != nil {
			return nil, fetch.LocalError(err).Code
		}
	}
	dir, err := destinationDir(saveDir, spec.RelativePath, true)
	if err != nil {
		return nil, fetch.LocalError(err).Code
	}
	if err := e.checkTarget(dir, spec.FileName); err != nil {
		return nil, "DENIED"
	}
	if _, err := e.stagingDir(saveDir, true); err != nil {
		return nil, fetch.LocalError(err).Code
	}
	size := int64(-1)
	if spec.ExpectedBytes != nil {
		size = int64(*spec.ExpectedBytes)
	}
	j := newJob(checkpoint.Record{
		Spec: spec, Priority: spec.Priority, SaveDir: saveDir, Phase: "queued", Mode: "unknown", Size: size, SequenceEnd: sequenceBlock,
	}, 1)
	if err := e.save(&j.record, nil); err != nil {
		return nil, fetch.LocalError(err).Code
	}
	j.mu.Lock()
	e.mu.Lock()
	e.jobs[spec.JobID] = j
	e.mu.Unlock()
	e.start(j, source)
	j.mu.Unlock()
	return j, ""
}

func (e *Engine) control(j *job, operation string) (*ipc.Snapshot, string) {
	next := "paused"
	if operation == "cancel" {
		next = "canceled"
	}
	if j.record.Phase == next {
		return nil, ""
	}
	if j.finishing || j.record.Phase == "completed" || j.record.Phase == "canceled" || j.record.PublishName != "" {
		return nil, "CONFLICT"
	}
	run := j.result
	if run == nil {
		if err := e.stopJob(j, next); err != nil {
			return nil, fetch.LocalError(err).Code
		}
		e.remember(j)
		return nil, ""
	}
	if j.stop == "" || next == "canceled" {
		j.stop = next
	}
	j.cancel()
	j.mu.Unlock()
	// Usually the final durable snapshot is ready immediately. Bound the
	// wait on slow disks. The subscription delivers the transition after sync.
	select {
	case <-run.done:
	case <-time.After(50 * time.Millisecond):
		j.mu.Lock()
		if j.result == run {
			current := j.snapshot()
			return &current, ""
		}
		j.mu.Unlock()
	}
	j.mu.Lock()
	if run.err != nil {
		return nil, fetch.LocalError(run.err).Code
	}
	return &run.snapshot, ""
}

func (e *Engine) stopJob(j *job, next string) error {
	if next != "canceled" {
		return e.phase(j, next, "")
	}
	return e.discard(j, "canceled", "")
}

func (e *Engine) discard(j *job, phase, code string) error {
	r := j.record
	clearRecord(&r)
	r.Phase, r.Error = phase, code
	if phase == "canceled" {
		r.FinishedAt = finishTime()
	}
	// Persist the cleanup intent before unlinking. A restart can finish
	// cleanup, and a failed reservation cannot destroy resumable data.
	if err := e.persist(j, &r, nil); err != nil {
		j.unreserved = j.seq == j.record.SequenceEnd
		return err
	}
	cleanupErr := j.disk(func() error { return e.removePart(&r) })
	j.record = r
	j.resetProgress()
	if cleanupErr != nil {
		return errors.Join(cleanupErr, e.phase(j, "failed", fetch.LocalError(cleanupErr).Code))
	}
	return e.emit(j, true)
}

func clearRecord(r *checkpoint.Record) {
	r.ETag, r.Digest, r.PublishName = "", "", ""
	r.MovePending = false
	r.LastModified, r.ResourceKey = "", ""
	r.ClearChunks()
}

func (j *job) resetProgress() {
	j.bytes, j.committed, j.baseline = 0, 0, 0
	j.resetAttempts()
}

var errSharedPart = errors.New("staging file has multiple links")

func openPart(dir, path string, resume bool) (*os.File, error) {
	tree, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	path, err = filepath.Rel(dir, path)
	if err != nil {
		return nil, err
	}
	if resume {
		return openExisting(tree, path, true)
	}
	file, err := tree.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if err == nil || !errors.Is(err, fs.ErrExist) {
		return file, err
	}
	return openExisting(tree, path, resume)
}

func openExisting(tree *os.Root, path string, resume bool) (*os.File, error) {
	entry, err := tree.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !entry.Mode().IsRegular() {
		return nil, errors.New("invalid staging file")
	}
	if !resume {
		// With no reusable bitmap there is no reason to write an old inode.
		if err := tree.Remove(path); err != nil {
			return nil, err
		}
		return tree.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	}
	file, err := tree.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	opened, err := file.Stat()
	if err != nil || !os.SameFile(entry, opened) {
		file.Close()
		return nil, errors.New("staging file changed")
	}
	links, err := linkCount(file, opened)
	if err != nil || links != 1 {
		file.Close()
		if err != nil {
			return nil, err
		}
		return nil, errSharedPart
	}
	return file, nil
}
