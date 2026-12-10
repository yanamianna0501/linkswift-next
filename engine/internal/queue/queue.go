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
	mu       sync.Mutex
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	client   *http.Client
	slots    *scheduler
	store    *checkpoint.Store
	output   string
	stateKey string
	linkFile func(string, string) error
	jobs     map[string]*job
	sessions map[*Session]struct{}
}

type job struct {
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
	done         chan struct{}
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
	records, err := store.Load()
	if err != nil {
		return nil, err
	}
	e := &Engine{
		client: policy.Client(), slots: newScheduler(), store: store, output: output, linkFile: os.Link,
		stateKey: hex.EncodeToString(key[:16]), jobs: make(map[string]*job), sessions: make(map[*Session]struct{}),
	}
	if _, err := e.stagingDir(output, true); err != nil {
		return nil, err
	}
	for _, r := range records {
		if err := e.recover(r); err != nil {
			return nil, err
		}
	}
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
	if !r.Published && r.PublishName != "" {
		published, err := e.recoverPublication(&recovered)
		if err != nil {
			return err
		}
		if published {
			recovered.Published, recovered.Phase, recovered.Error = true, "completed", ""
		} else if r.MovePending && r.Phase == "completed" {
			recovered.Phase, recovered.Error = "needs_source", ""
		}
	}
	switch recovered.Phase {
	case "completed", "canceled", "paused", "needs_source", "failed":
	default:
		recovered.Phase, recovered.Error = "needs_source", ""
	}
	if recovered.Phase != "completed" {
		recovered.PublishName, recovered.Digest = "", ""
	}
	recovered.MovePending = false
	if recovered.Phase == "canceled" || recovered.Error == "HASH_MISMATCH" {
		if err := e.removePart(&recovered); err != nil {
			return err
		}
		recovered.Bitmap = nil
	}
	if recovered.Phase != r.Phase || recovered.PublishName != r.PublishName ||
		recovered.Published != r.Published || recovered.SaveDir != r.SaveDir || r.MovePending {
		if err := e.store.Save(&recovered, nil); err != nil {
			return err
		}
	}
	if recovered.Published {
		if err := e.removePart(&recovered); err != nil {
			return err
		}
	}
	j := newJob(recovered, recovered.SequenceEnd)
	j.recount()
	e.jobs[r.Spec.JobID] = j
	return nil
}

func (j *job) recount() {
	if j.record.Mode == "stream" {
		if j.record.Published {
			j.bytes = j.record.Size
		}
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
	return e.store.Close()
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
		case j.record.Has(index):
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

// emit runs under e.mu. The durable sequence reservation lets resumed hosts
// advance even if the last emitted progress snapshot had no checkpoint write.
func (e *Engine) emit(j *job, force bool) {
	now := time.Now()
	if !force && now.Sub(j.lastProgress) < progressInterval {
		return
	}
	if j.seq == j.record.SequenceEnd {
		old := j.record.SequenceEnd
		if old > ipc.UInt(1<<63-1)-sequenceBlock {
			return
		}
		j.record.SequenceEnd += sequenceBlock
		if err := e.store.Save(&j.record, nil); err != nil {
			j.record.SequenceEnd = old
			return
		}
	}
	j.lastProgress = now
	j.seq++
	event := ipc.Event{V: 1, Event: "progress", Snapshot: j.snapshot()}
	for session := range e.sessions {
		if after, found := session.jobs[j.record.Spec.JobID]; found && j.seq > after {
			session.send(event)
			session.jobs[j.record.Spec.JobID] = j.seq
		}
	}
}

func (e *Engine) phase(j *job, next, code string) bool {
	j.record.Phase, j.record.Error = next, code
	ok := e.store.Save(&j.record, nil) == nil
	if !ok {
		j.record.Phase, j.record.Error = "failed", "IO"
	}
	e.emit(j, true)
	return ok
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
	defer e.mu.Unlock()
	if s.closed {
		return
	}
	sendError := func(code string) { s.send(ipc.Reply{V: 1, ID: req.ID, Error: code}) }
	if e.ctx.Err() != nil {
		sendError("CONFLICT")
		return
	}
	sendSnapshot := func(j *job) {
		snapshot := j.snapshot()
		s.send(ipc.Reply{V: 1, ID: req.ID, OK: true, Snapshot: &snapshot})
	}
	if req.Op == "submit" {
		j, code := e.submit(*req.Spec, *req.Source)
		if code != "" {
			sendError(code)
		} else {
			sendSnapshot(j)
		}
		return
	}
	j := e.jobs[req.JobID]
	if j == nil {
		sendError("NOT_FOUND")
		return
	}
	switch req.Op {
	case "get":
		sendSnapshot(j)
	case "subscribe":
		sendSnapshot(j)
		s.jobs[j.record.Spec.JobID] = max(req.AfterSeq, j.seq)
		e.sessions[s] = struct{}{}
	case "chunks":
		chunks, next := j.chunks(req.From, req.Limit)
		s.send(ipc.Reply{V: 1, ID: req.ID, OK: true, Chunks: chunks, Next: next})
	case "pause", "cancel":
		code := e.control(j, req.Op)
		if s.closed {
			return
		}
		if code != "" {
			sendError(code)
		} else {
			sendSnapshot(j)
		}
	case "resume":
		phase := j.record.Phase
		if j.done != nil || (phase != "paused" && phase != "needs_source" && phase != "failed") {
			sendError("CONFLICT")
		} else if _, err := policy.Parse(req.Source.URL); err != nil {
			sendError("DENIED")
		} else if !e.phase(j, "queued", "") {
			sendError("IO")
		} else {
			e.start(j, *req.Source)
			sendSnapshot(j)
		}
	default:
		sendError("INVALID")
	}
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
	if existing := e.jobs[spec.JobID]; existing != nil {
		if reflect.DeepEqual(existing.record.Spec, spec) {
			return existing, ""
		}
		return nil, "CONFLICT"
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
	if err := e.store.Save(&j.record, nil); err != nil {
		return nil, "IO"
	}
	e.jobs[spec.JobID] = j
	e.start(j, source)
	return j, ""
}

func (e *Engine) control(j *job, operation string) string {
	next := "paused"
	if operation == "cancel" {
		next = "canceled"
	}
	if j.record.Phase == next {
		return ""
	}
	if j.record.Phase == "completed" || j.record.Phase == "canceled" {
		return "CONFLICT"
	}
	if j.done == nil {
		if !e.stopJob(j, next) {
			return "IO"
		}
		return ""
	}
	if j.stop == "" || next == "canceled" {
		j.stop = next
	}
	j.cancel()
	done := j.done
	e.mu.Unlock()
	<-done
	e.mu.Lock()
	if j.record.Phase == "failed" {
		return "IO"
	}
	return ""
}

func (e *Engine) stopJob(j *job, next string) bool {
	if next == "canceled" {
		e.clear(j)
	}
	ok := e.phase(j, next, "")
	if next == "canceled" {
		ok = e.remove(j) && ok
	}
	return ok
}

func (e *Engine) remove(j *job) bool {
	return e.removePart(&j.record) == nil
}

func (e *Engine) clear(j *job) {
	j.record.ETag, j.record.Digest, j.record.PublishName = "", "", ""
	j.record.MovePending = false
	j.record.Bitmap = nil
	j.bytes, j.committed = 0, 0
	j.resetAttempts()
}

func openPart(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if err == nil || !errors.Is(err, fs.ErrExist) {
		return file, err
	}
	entry, err := os.Lstat(path)
	if err != nil || !entry.Mode().IsRegular() {
		return nil, errors.New("invalid staging file")
	}
	file, err = os.OpenFile(path, os.O_RDWR, 0)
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
