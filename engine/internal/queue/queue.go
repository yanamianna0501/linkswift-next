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
	historyErr      error
	pruneMu         sync.Mutex
	syncPublication func(string, string, bool) error
	save            func(*checkpoint.Record, *os.File) error
	mu              sync.Mutex
	ctx             context.Context
	cancel          context.CancelFunc
	wg              sync.WaitGroup
	client          *http.Client
	slots           *scheduler
	store           *checkpoint.Store
	output          string
	stateKey        string
	linkFile        func(string, string) error
	jobs            map[string]*job
	sessions        map[*Session]struct{}
}

type runResult struct {
	done     chan struct{}
	snapshot ipc.Snapshot
	code     string
}

type job struct {
	mu           sync.Mutex
	result       *runResult
	unreserved   bool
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
	store, err := checkpoint.Open(stateDir)
	if err != nil {
		return nil, err
	}
	e, err := open(store, stateDir, downloadDir)
	if err != nil {
		store.Close()
	}
	return e, err
}

func open(store *checkpoint.Store, state, output string) (*Engine, error) {
	absolute, err := filepath.Abs(state)
	if err != nil {
		return nil, err
	}
	canonical, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, err
	}
	// Keep independent state roots isolated when they share a Downloads folder.
	key := sha256.Sum256([]byte(canonical))
	output, err = filepath.Abs(output)
	if err != nil {
		return nil, err
	}
	output, err = resolveSaveDir(output)
	if err != nil {
		return nil, err
	}
	unavailable := make(map[string]error)
	records, err := store.LoadReporting(func(id string, err error) { unavailable[id] = err })
	if err != nil {
		return nil, err
	}
	e := &Engine{
		unavailable: unavailable, pending: make(map[string]chan struct{}), files: make(chan struct{}, globalLimit),
		syncPublication: syncPublication, save: store.Save,
		client: policy.Client(), slots: newScheduler(), store: store, output: output,
		stateKey: hex.EncodeToString(key[:16]), jobs: make(map[string]*job), sessions: make(map[*Session]struct{}),
	}
	if _, err := e.stagingDir(output, true); err != nil {
		return nil, err
	}
	for _, r := range records {
		if err := e.recover(r); err != nil {
			e.unavailable[r.Spec.JobID] = err
			continue
		}
		e.remember(e.jobs[r.Spec.JobID])
	}
	e.restoreHistory()
	e.ctx, e.cancel = context.WithCancel(context.Background())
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
	if _, err := checkedSubdirs(recovered.SaveDir, nil, false); err != nil {
		return err
	}
	if !r.Published && r.PublishName != "" {
		published, err := e.recoverPublication(&recovered)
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
		recovered.Bitmap = nil
	} else {
		recovered.PublishName, recovered.Digest = "", ""
	}
	recovered.MovePending = false
	if recovered.Phase == "canceled" || recovered.Error == "HASH_MISMATCH" {
		if err := e.removePart(&recovered); err != nil {
			return err
		}
		recovered.Bitmap = nil
	}
	// The old high-water mark might itself have been delivered. Make the
	// next block durable even when no recovery transition was needed.
	seq := recovered.SequenceEnd
	if err := reserve(&recovered); err != nil {
		return err
	}
	if err := e.save(&recovered, nil); err != nil {
		return err
	}
	if recovered.Published {
		if err := e.removePart(&recovered); err != nil {
			return err
		}
	}
	j := newJob(recovered, seq+1)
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

// persist reserves the next event in the same replacement as the transition.
// Callers hold j.mu, so no intermediate state is observable by RPC readers.
func (e *Engine) persist(j *job, r *checkpoint.Record, part *os.File) error {
	if j.seq == r.SequenceEnd {
		if err := reserve(r); err != nil {
			return err
		}
	}
	return e.save(r, part)
}

func (e *Engine) emit(j *job, force bool) error {
	now := time.Now()
	if !force && now.Sub(j.lastProgress) < progressInterval {
		return nil
	}
	if j.seq == j.record.SequenceEnd {
		r := j.record
		if err := e.persist(j, &r, nil); err != nil {
			return err
		}
		j.record.SequenceEnd = r.SequenceEnd
	}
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
	if next == "canceled" {
		r.FinishedAt = finishTime()
	}
	if err := e.persist(j, &r, nil); err != nil {
		// Report a local I/O failure only within an already durable block.
		// Leave the previous on-disk intent intact for recovery.
		if j.seq == j.record.SequenceEnd {
			j.unreserved = true
		} else {
			j.record.Phase, j.record.Error = "failed", "IO"
			err = errors.Join(err, e.emit(j, true))
		}
		return err
	}
	j.record = r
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

func (s *Session) Handle(req ipc.Request) {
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

	var code string
	if req.Op == "submit" {
		j, code = e.submit(*req.Spec, *req.Source)
	} else if unavailable != nil {
		code = "IO"
	} else if j == nil {
		code = "NOT_FOUND"
	}
	reply := ipc.Reply{V: 1, ID: req.ID}
	if code == "" {
		j.mu.Lock()
		defer j.mu.Unlock()
		switch {
		case j.unreserved:
			code = "IO"
		case req.Op == "chunks":
			reply.Chunks, reply.Next = j.chunks(req.From, req.Limit)
		case req.Op == "pause" || req.Op == "cancel":
			reply.Snapshot, code = e.control(j, req.Op)
		case req.Op == "resume":
			code = e.resume(j, *req.Source)
		case req.Op == "get" || req.Op == "submit" || req.Op == "subscribe":
		default:
			code = "INVALID"
		}
		if code == "" && reply.Snapshot == nil && req.Op != "chunks" {
			snapshot := j.snapshot()
			reply.Snapshot = &snapshot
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
	phase := j.record.Phase
	if j.result != nil || (phase != "paused" && phase != "needs_source" && phase != "failed") {
		return "CONFLICT"
	}
	if _, err := policy.Parse(source.URL); err != nil {
		return "DENIED"
	}
	if j.record.PublishName != "" {
		// Never reopen a part which could already be linked to a final file.
		published, err := e.recoverPublication(&j.record)
		if err != nil {
			return "IO"
		}
		if published {
			if err := e.complete(j); err != nil {
				return "IO"
			}
			e.remember(j)
			return ""
		}
		j.record.PublishName, j.record.Digest, j.record.MovePending = "", "", false
	}
	if e.phase(j, "queued", "") != nil {
		return "IO"
	}
	e.start(j, source)
	return ""
}

func (e *Engine) submit(spec ipc.Spec, source ipc.Source) (*job, string) {
	if !ipc.ValidBasename(spec.FileName) ||
		(spec.SaveDir != "" && (!ipc.ValidSaveDir(spec.SaveDir) || !filepath.IsAbs(spec.SaveDir))) ||
		(spec.RelativePath != "" && !ipc.ValidRelativePath(spec.RelativePath)) {
		return nil, "INVALID"
	}
	if _, err := policy.Parse(source.URL); err != nil {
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
		var err error
		saveDir, err = resolveSaveDir(spec.SaveDir)
		if err != nil {
			return nil, "IO"
		}
	}
	if _, err := destinationDir(saveDir, spec.RelativePath, true); err != nil {
		return nil, "IO"
	}
	if _, err := e.stagingDir(saveDir, true); err != nil {
		return nil, "IO"
	}
	size := int64(-1)
	if spec.ExpectedBytes != nil {
		size = int64(*spec.ExpectedBytes)
	}
	j := newJob(checkpoint.Record{
		Spec: spec, SaveDir: saveDir, Phase: "queued", Mode: "unknown", Size: size, SequenceEnd: sequenceBlock,
	}, 1)
	if err := e.save(&j.record, nil); err != nil {
		return nil, "IO"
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
	if j.record.Phase == "completed" || j.record.Phase == "canceled" || j.record.PublishName != "" {
		return nil, "CONFLICT"
	}
	run := j.result
	if run == nil {
		if err := e.stopJob(j, next); err != nil {
			return nil, "IO"
		}
		e.remember(j)
		return nil, ""
	}
	if j.stop == "" || next == "canceled" {
		j.stop = next
	}
	j.cancel()
	j.mu.Unlock()
	<-run.done
	j.mu.Lock()
	if run.code != "" {
		return nil, run.code
	}
	return &run.snapshot, ""
}

func (e *Engine) stopJob(j *job, next string) error {
	if next == "canceled" {
		e.clear(j)
		if err := e.removePart(&j.record); err != nil {
			return errors.Join(err, e.phase(j, "failed", "IO"))
		}
	}
	return e.phase(j, next, "")
}

func (e *Engine) remove(j *job) bool {
	return e.removePart(&j.record) == nil
}

func (e *Engine) clear(j *job) {
	j.record.ETag, j.record.Digest, j.record.PublishName = "", "", ""
	j.record.MovePending = false
	j.record.LastModified, j.record.ResourceKey = "", ""
	j.record.Bitmap = nil
	j.bytes, j.committed = 0, 0
	j.resetAttempts()
}

func openPart(dir, path string) (*os.File, error) {
	tree, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	path, err = filepath.Rel(dir, path)
	if err != nil {
		return nil, err
	}
	file, err := tree.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if err == nil || !errors.Is(err, fs.ErrExist) {
		return file, err
	}
	entry, err := tree.Lstat(path)
	if err != nil || !entry.Mode().IsRegular() {
		return nil, errors.New("invalid staging file")
	}
	file, err = tree.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	opened, err := file.Stat()
	if err != nil || !os.SameFile(entry, opened) {
		file.Close()
		return nil, errors.New("staging file changed")
	}
	return file, nil
}
