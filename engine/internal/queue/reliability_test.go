package queue

import (
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
)

const otherID = "b9602f16-54e0-4485-8453-d861f90f5d60"

func testEngine(t *testing.T) *Engine {
	t.Helper()
	e, err := Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := e.Close(); err != nil {
			t.Error(err)
		}
	})
	return e
}

func paused(id, dir string) checkpoint.Record {
	return checkpoint.Record{Spec: ipc.Spec{JobID: id, FileName: "file.bin", Provider: "quark", FileID: "object"}, SaveDir: dir, Phase: "paused", Mode: "range", Size: 1, ETag: `"v"`, SequenceEnd: 10}
}

func TestResumeIdentity(t *testing.T) {
	e := testEngine(t)
	const original = "https://cdn.example/file?id=42&sign=old&expires=1"
	for _, tc := range []struct {
		name, url, tag, date string
		checksum, resume     bool
	}{
		{"refreshed", "https://cdn.example/file?expires=2&id=42&sign=new", `"v"`, "then", false, true},
		{"missing date", original, `"v"`, "", false, true},
		{"date changed", original, `"v"`, "now", true, false},
		{"upper weak", original, `W/"v"`, "then", false, false},
		{"lower weak", original, `w/"v"`, "then", false, false},
		{"different object", "https://cdn.example/file?id=43", `"v"`, "then", false, false},
		{"different path", "https://cdn.example/new?id=42", `"v"`, "then", false, false},
		{"different origin", "https://other.example/file?id=42", `"v"`, "then", false, false},
		{"checksum protected", "https://other.example/changed", `"v"`, "then", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := paused(testID, e.output)
			r.ResourceKey = resourceKey(r.Spec, original)
			r.LastModified = "then"
			r.ETag = tc.tag
			r = r.WithChunks([]checkpoint.Chunk{{Index: 0, SHA256: sha256.Sum256([]byte{0})}})
			if tc.checksum {
				digest := testDigest
				r.Spec.ExpectedSHA256 = &digest
			}
			j := newJob(r, 1)
			j.recount()
			f, err := os.CreateTemp(t.TempDir(), "part")
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			if err := f.Truncate(1); err != nil {
				t.Fatal(err)
			}
			result := probe.Result{Mode: "range", Size: 1, ETag: tc.tag, LastModified: tc.date}
			if failure := e.prepare(t.Context(), j, f, result, resourceKey(r.Spec, tc.url)); failure != nil {
				t.Fatal(failure)
			}
			if j.record.Has(0) != tc.resume || (j.bytes == 1) != tc.resume {
				t.Fatal(j.record)
			}
		})
	}
}

func TestSequenceAndRecoveryIsolation(t *testing.T) {
	state, output := t.TempDir(), t.TempDir()
	s, err := checkpoint.Open(state)
	if err != nil {
		t.Fatal(err)
	}
	r := paused(testID, output)
	if err := s.Save(&r, nil); err != nil {
		t.Fatal(err)
	}
	bad := paused(otherID, filepath.Join(output, "not-dir"))
	if err := os.WriteFile(bad.SaveDir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	bad.Phase = "paused"
	if err := s.Save(&bad, nil); err != nil {
		t.Fatal(err)
	}
	const corrupt = "b9602f16-54e0-4485-8453-d861f90f5d61"
	if err := os.WriteFile(filepath.Join(state, corrupt+".json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	s.Close()
	seq := r.SequenceEnd
	for range 2 {
		e, err := Open(state, output)
		if err != nil {
			t.Fatal(err)
		}
		j := e.jobs[testID]
		var reply ipc.Reply
		session := e.NewSession(func(v ipc.Envelope) { reply = v.(ipc.Reply) })
		session.Handle(ipc.Request{Op: "get", JobID: testID})
		if !reply.OK || reply.Snapshot.Seq != seq+1 || j.record.SequenceEnd <= j.seq {
			t.Fatal("reused reservation", j)
		}
		seq = j.record.SequenceEnd
		for _, id := range []string{otherID, corrupt} {
			session.Handle(ipc.Request{Op: "get", JobID: id})
			if reply.Error != "IO" {
				t.Fatal(reply)
			}
		}
		session.Close()
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestReservationFailure(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	j := newJob(r, r.SequenceEnd)
	j.mu.Lock()
	defer j.mu.Unlock()
	injected := errors.New("checkpoint failed")
	e.save = func(*checkpoint.Record, *os.File) error { return injected }
	if err := e.emit(j, true); !errors.Is(err, injected) || !j.unreserved {
		t.Fatal(err)
	}
	if err := e.phase(j, "queued", ""); !errors.Is(err, injected) {
		t.Fatal(err)
	}
	if j.seq != r.SequenceEnd || j.record.SequenceEnd != r.SequenceEnd || j.record.Phase != "paused" {
		t.Fatal(j.record)
	}
}

func TestControlWaitsForItsOwnGeneration(t *testing.T) {
	e := testEngine(t)
	j := newJob(paused(testID, e.output), 1)
	j.record.Phase = "downloading"
	stopping := make(chan struct{})
	run := &runResult{done: make(chan struct{})}
	j.result = run
	j.cancel = func() { close(stopping) }
	got := make(chan *ipc.Snapshot, 1)
	go func() {
		j.mu.Lock()
		defer j.mu.Unlock()
		snapshot, _ := e.control(j, "pause")
		got <- snapshot
	}()
	receive(t, stopping)
	j.mu.Lock()
	j.record.Phase = "paused"
	run.snapshot = j.snapshot()
	j.result = nil
	close(run.done)
	// Resume gets the lock before the waiter can reacquire it.
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		<-req.Context().Done()
		return nil, req.Context().Err()
	})
	code := e.resume(j, ipc.Source{URL: "https://example.org/"})
	j.mu.Unlock()
	if snapshot := receive(t, got); code != "" || snapshot == nil || snapshot.Phase != "paused" || snapshot.Seq != 1 {
		t.Fatal(code, snapshot)
	}
}

func TestRunningCancelReportsCleanupFailure(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	path, err := e.partPath(&r, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "child"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	j := newJob(r, 1)
	j.mu.Lock()
	defer j.mu.Unlock()
	e.start(j, ipc.Source{URL: "https://example.org/"})
	if _, code := e.control(j, "cancel"); code != "IO" || j.record.Phase != "failed" {
		t.Fatal(code, j.record)
	}
}

func TestIndependentJobsAndFileLimit(t *testing.T) {
	e := testEngine(t)
	j := newJob(paused(testID, e.output), 1)
	other := newJob(paused(otherID, e.output), 1)
	e.jobs[otherID] = other
	blocked, release := make(chan struct{}), make(chan struct{})
	e.save = func(*checkpoint.Record, *os.File) error { close(blocked); <-release; return nil }
	done := make(chan error, 1)
	go func() { j.mu.Lock(); defer j.mu.Unlock(); done <- e.phase(j, "queued", "") }()
	receive(t, blocked)
	reply := make(chan ipc.Envelope, 1)
	s := e.NewSession(func(v ipc.Envelope) { reply <- v })
	go s.Handle(ipc.Request{Op: "get", JobID: otherID})
	select {
	case <-reply:
	case <-time.After(time.Second):
		t.Error("unrelated RPC blocked")
	}
	close(release)
	if err := receive(t, done); err != nil {
		t.Fatal(err)
	}
	s.Close()
	for range cap(e.files) {
		e.files <- struct{}{}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if failure := e.probeAndTransfer(ctx, other, ipc.Source{}, "", nil); failure != nil {
		t.Fatal(failure)
	}
	part, err := e.partPath(&other.record, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(part); !os.IsNotExist(err) {
		t.Fatal("opened a staging file without capacity")
	}
}

func TestPruneOnlyTerminalHistory(t *testing.T) {
	e := testEngine(t)
	for _, id := range []string{testID, otherID} {
		j := newJob(paused(id, e.output), 1)
		e.jobs[id] = j
		if id == testID {
			j.record.Phase = "canceled"
		}
		if err := e.save(&j.record, nil); err != nil {
			t.Fatal(err)
		}
		e.remember(j)
	}
	if err := e.PruneHistory(0); err != nil {
		t.Fatal(err)
	}
	r, err := e.store.Load()
	if err != nil || len(r) != 1 || r[0].Spec.JobID != otherID || e.jobs[testID] != nil {
		t.Fatal(err, r)
	}
}

func TestResumeReplacesHardLinkedPart(t *testing.T) {
	for _, original := range []string{"user data", "X"} {
		t.Run(original, func(t *testing.T) {
			e := testEngine(t)
			source := ipc.Source{URL: "https://example.org/object"}
			r := paused(testID, e.output)
			r.ResourceKey = resourceKey(r.Spec, source.URL)
			r.Mark(0)
			part, err := e.partPath(&r, false)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(part, []byte("!"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := e.store.Save(&r, nil); err != nil {
				t.Fatal(err)
			}
			user := filepath.Join(e.output, "user.txt")
			if err := os.WriteFile(user, []byte(original), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(part); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(user, part); err != nil {
				t.Fatal(err)
			}
			invalidated := false
			e.save = func(record *checkpoint.Record, f *os.File) error {
				if !invalidated && len(record.Bitmap) == 0 {
					staged, err := os.Stat(part)
					other, userErr := os.Stat(user)
					if err != nil || userErr != nil || !os.SameFile(staged, other) {
						t.Error("staging replaced before bitmap invalidation")
					}
					invalidated = true
				}
				return e.store.Save(record, f)
			}
			e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
				res := partialResponse(0, 0, 1, io.NopCloser(strings.NewReader("!")))
				res.Header.Set("ETag", r.ETag)
				return res, nil
			})
			j := newJob(r, 1)
			j.recount()
			j.mu.Lock()
			code := e.resume(j, source)
			run := j.result
			j.mu.Unlock()
			if code != "" {
				t.Fatal(code)
			}
			receive(t, run.done)
			if data, err := os.ReadFile(user); err != nil || string(data) != original {
				t.Fatal("user file changed", string(data), err)
			}
			if !invalidated || run.snapshot.Phase != "completed" {
				t.Fatal("did not restart safely", run.snapshot)
			}
			if data, err := os.ReadFile(filepath.Join(e.output, r.Spec.FileName)); err != nil || string(data) != "!" {
				t.Fatal("incorrect download", string(data), err)
			}
		})
	}
}

// Simulate a restart between two chunks with a refreshed signed URL and no
// expected checksum. The first chunk must remain untouched.
func TestSignedResumeThroughPublication(t *testing.T) {
	state, output := t.TempDir(), t.TempDir()
	first, err := Open(state, output)
	if err != nil {
		t.Fatal(err)
	}
	r := paused(testID, first.output)
	r.Size = fetch.ChunkSize + 1
	r.ResourceKey = resourceKey(r.Spec, "https://cdn.example/object?token=old")
	r.LastModified = "Sun, 06 Nov 1994 08:49:37 GMT"
	part, err := first.partPath(&r, false)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(part)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(r.Size); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("first"), 0); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, fetch.ChunkSize)
	copy(data, "first")
	r = r.WithChunks([]checkpoint.Chunk{{Index: 0, SHA256: sha256.Sum256(data)}})
	if err := first.store.Save(&r, f); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	e, err := Open(state, output)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		var contentRange string
		switch req.Header.Get("Range") {
		case "bytes=0-0":
			contentRange = "bytes 0-0/4194305"
		case "bytes=4194304-4194304":
			contentRange = "bytes 4194304-4194304/4194305"
			if req.Header.Get("If-Range") != r.ETag {
				t.Error("missing validator")
			}
		default:
			t.Errorf("unexpected request %s", req.Header.Get("Range"))
			return &http.Response{StatusCode: 403, Body: http.NoBody}, nil
		}
		header := make(http.Header)
		header.Set("ETag", r.ETag)
		header.Set("Content-Range", contentRange)
		header.Set("Last-Modified", r.LastModified)
		return &http.Response{StatusCode: 206, Header: header, ContentLength: 1, Body: io.NopCloser(strings.NewReader("!"))}, nil
	})
	j := e.jobs[testID]
	j.mu.Lock()
	code := e.resume(j, ipc.Source{URL: "https://cdn.example/object?token=fresh"})
	run := j.result
	j.mu.Unlock()
	if code != "" {
		t.Fatal(code)
	}
	receive(t, run.done)
	if run.snapshot.Phase != "completed" || run.snapshot.CommittedBytes != ipc.UInt(r.Size) {
		t.Fatal(run.snapshot)
	}
	data, err = os.ReadFile(filepath.Join(output, r.Spec.FileName))
	if err != nil || int64(len(data)) != r.Size || string(data[:5]) != "first" || data[len(data)-1] != '!' {
		t.Fatal("published data mismatch", err)
	}
}

func TestTerminalHistoryLazyReservation(t *testing.T) {
	state, output := t.TempDir(), t.TempDir()
	store, err := checkpoint.Open(state)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{testID, otherID}
	for _, id := range ids {
		r := paused(id, output)
		r.Phase = "canceled"
		if id == testID {
			r.Phase, r.Published, r.Digest, r.PublishName, r.Size = "completed", true, testDigest, "file.bin", 0
		}
		if err := store.Save(&r, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	last := make(map[string]ipc.UInt)
	for round := range 5 {
		files := map[string]os.FileInfo{}
		for _, id := range ids {
			files[id], err = os.Stat(filepath.Join(state, id+".json"))
			if err != nil {
				t.Fatal(err)
			}
		}
		e, err := Open(state, output)
		if err != nil {
			t.Fatal(err)
		}
		var reply ipc.Reply
		s := e.NewSession(func(v ipc.Envelope) { reply = v.(ipc.Reply) })
		for _, id := range ids {
			info, err := os.Stat(filepath.Join(state, id+".json"))
			if err != nil || !os.SameFile(files[id], info) {
				t.Fatal("checkpoint replaced at startup", id, err)
			}
			// No RPC before the next restart.
			if round == 1 {
				continue
			}
			s.Handle(ipc.Request{Op: "subscribe", JobID: id})
			if !reply.OK || reply.Snapshot.Seq <= last[id] {
				t.Fatal("sequence reused", reply)
			}
			last[id] = reply.Snapshot.Seq
			s.Handle(ipc.Request{Op: "get", JobID: id})
			if reply.Snapshot.Seq != last[id] {
				t.Fatal("read consumed another reservation")
			}
		}
		s.Close()
		if err := e.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSourceChangedRestart(t *testing.T) {
	state, dir := t.TempDir(), t.TempDir()
	e, err := Open(state, dir)
	if err != nil {
		t.Fatal(err)
	}
	r := paused(testID, e.output)
	r.Phase = "downloading"
	r.Mark(0)
	j := newJob(r, 1)
	j.recount()
	j.mu.Lock()
	err = e.invalidatePart(j)
	j.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	records, err := e.store.Load()
	if err != nil || len(records) != 1 || records[0].Mode != "unknown" || records[0].Phase != "probing" || records[0].Generation != 1 || records[0].Has(0) {
		t.Fatal(records, err)
	}
	if err = e.Close(); err != nil {
		t.Fatal(err)
	}
	e, err = Open(state, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	got := e.jobs[testID]
	if got == nil || got.record.Phase != "needs_source" || got.bytes != 0 {
		t.Fatal(got)
	}
}

func TestFailedRecordTransactionsAndReservationRecovery(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Mark(0)
	if err := e.store.Save(&r, nil); err != nil {
		t.Fatal(err)
	}
	j := newJob(r, r.SequenceEnd)
	j.recount()
	e.jobs[testID] = j
	e.save = func(*checkpoint.Record, *os.File) error { return errors.New("disk unavailable") }
	j.mu.Lock()
	if e.invalidatePart(j) == nil || e.stopJob(j, "canceled") == nil || j.bytes != 1 || j.committed != 1 || !j.record.Has(0) || j.record.Generation != 0 || j.seq != r.SequenceEnd || !j.unreserved {
		t.Fatal(j.record)
	}
	j.mu.Unlock()
	var reply ipc.Reply
	s := e.NewSession(func(v ipc.Envelope) { reply = v.(ipc.Reply) })
	defer s.Close()
	req := ipc.Request{Op: "get", JobID: testID}
	s.Handle(req)
	if reply.Error != "IO" {
		t.Fatal(reply)
	}
	e.save = e.store.Save
	s.Handle(req)
	if !reply.OK || j.unreserved || reply.Snapshot.Seq != r.SequenceEnd+1 || j.record.SequenceEnd <= j.seq {
		t.Fatal(reply)
	}
}

func TestProbe200HandsOffOneShotBody(t *testing.T) {
	e := testEngine(t)
	j := newJob(paused(testID, e.output), 1)
	calls, closes := 0, 0
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.Header.Get("Range") != "bytes=0-0" {
			t.Error("unnecessary GET")
		}
		return &http.Response{StatusCode: 200, ContentLength: 3, Body: trackedBody{strings.NewReader("abc"), func() { closes++ }}}, nil
	})
	if f := e.run(t.Context(), j, ipc.Source{URL: "https://example.org/"}); f != nil {
		t.Fatal(f)
	}
	data, err := os.ReadFile(filepath.Join(e.output, j.record.Spec.FileName))
	if err != nil || string(data) != "abc" || calls != 1 || closes != 1 || e.slots.active != 0 || len(e.files) != 0 {
		t.Fatal(calls, closes, string(data), err)
	}
}

func TestBackoffReleasesAndRevalidatesFile(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	path, err := e.partPath(&r, false)
	if err != nil {
		t.Fatal(err)
	}
	f, err := openPart(e.output, path, false)
	if err != nil {
		t.Fatal(err)
	}
	p := &partLease{file: f, dir: e.output, path: path}
	e.files = make(chan struct{}, 1)
	e.files <- struct{}{}
	done := make(chan error, 1)
	go func() { done <- e.backoff(t.Context(), p, time.Now().Add(700*time.Millisecond)) }()
	select {
	case e.files <- struct{}{}:
	case <-time.After(2 * time.Second):
		t.Fatal("backoff held file capacity")
	}
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	e.slots.releaseFile(e.files, "")
	if err := receive(t, done); err == nil {
		t.Fatal("replacement accepted")
	}
	if p.file != nil {
		p.file.Close()
		e.slots.releaseFile(e.files, "")
	}
}

func TestRangeBackoffResumesVerificationAndReleasesSlots(t *testing.T) {
	for _, cancelDuringWait := range []bool{false, true} {
		name := "resume"
		if cancelDuringWait {
			name = "cancel"
		}
		t.Run(name, func(t *testing.T) {
			e := testEngine(t)
			e.files = make(chan struct{}, 1)
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			j := newJob(paused(testID, e.output), 1)
			source := ipc.Source{URL: "https://example.org/file"}
			limited := make(chan struct{})
			calls := 0
			e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
				calls++
				if calls == 2 {
					close(limited)
					return &http.Response{StatusCode: 429, Header: http.Header{"Retry-After": {"2"}}, Body: http.NoBody}, nil
				}
				res := partialResponse(0, 0, 1, io.NopCloser(strings.NewReader("x")))
				res.Header.Set("ETag", `"v"`)
				return res, nil
			})
			done := make(chan *fetch.Failure, 1)
			go func() { done <- e.run(ctx, j, source) }()
			receive(t, limited)
			select {
			case e.files <- struct{}{}:
			case <-ctx.Done():
				t.Fatal("origin held the only file slot throughout backoff")
			}
			if cancelDuringWait {
				cancel()
			}
			e.slots.releaseFile(e.files, "")
			failure := receive(t, done)
			if !cancelDuringWait && (failure != nil || !j.record.Published || calls != 3) {
				t.Fatal("retry did not publish", failure, j.record.Phase, calls)
			}
			e.slots.mu.Lock()
			defer e.slots.mu.Unlock()
			if e.slots.active != 0 || len(e.files) != 0 || len(e.slots.fileUsers) != 0 || len(e.slots.pending) != 0 {
				t.Fatal("leaked scheduler capacity", e.slots.active, len(e.files), e.slots.fileUsers)
			}
		})
	}
}

func TestFailedHistoryDeleteRetainsJob(t *testing.T) {
	state := t.TempDir()
	e, err := Open(state, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	r := paused(testID, e.output)
	r.Phase = "canceled"
	j := newJob(r, 1)
	e.jobs[testID] = j
	e.remember(j)
	// A nonempty directory fails removal even for a privileged test process.
	path := filepath.Join(state, testID+".json")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(path, "child")
	if err := os.WriteFile(child, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := e.PruneHistory(0); err == nil {
		t.Fatal("expected delete error")
	}
	var reply ipc.Reply
	s := e.NewSession(func(v ipc.Envelope) { reply = v.(ipc.Reply) })
	defer s.Close()
	req := ipc.Request{Op: "get", JobID: testID}
	s.Handle(req)
	if !reply.OK || reply.Snapshot.Phase != "canceled" || len(e.history) != 1 {
		t.Fatal("lost history during failed delete", reply)
	}
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	if err := e.PruneHistory(0); err != nil {
		t.Fatal(err)
	}
	s.Handle(req)
	if reply.Error != "NOT_FOUND" || len(e.history) != 0 {
		t.Fatal("deleted history still visible", reply)
	}
}

func TestPrepareKeepsResetPrivateUntilSave(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Phase = "probing"
	r.Mark(0)
	j := newJob(r, 1)
	j.recount()
	file, err := os.CreateTemp(e.output, "part")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := file.Truncate(1); err != nil {
		t.Fatal(err)
	}
	calls := 0
	e.save = func(next *checkpoint.Record, f *os.File) error {
		calls++
		j.mu.Lock()
		defer j.mu.Unlock()
		if !j.record.Has(0) || j.committed != 1 || j.bytes != 1 || j.seq != 1 {
			t.Error("exposed incomplete preparation")
		}
		if next.Phase == "downloading" {
			return errors.New("disk full")
		}
		return e.store.Save(next, f)
	}
	f := e.prepare(t.Context(), j, file, probe.Result{Mode: "range", Size: 2, ETag: `"new"`}, "")
	if f == nil || f.Code != "IO" || calls != 2 || j.record.Mode != "unknown" || j.committed != 0 || j.bytes != 0 {
		t.Fatal("did not fall back to durable reset", f, calls, j.snapshot())
	}
	records, err := e.store.Load()
	if err != nil || len(records) != 1 || records[0].Generation != j.record.Generation || records[0].Has(0) {
		t.Fatal("invalid reset checkpoint", err, records)
	}
}

func TestSparsePreflightOnlyCreditsVerifiedBytes(t *testing.T) {
	e := testEngine(t)
	file, err := os.CreateTemp(e.output, "part")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	r := paused(testID, e.output)
	r.Size = 8 * fetch.ChunkSize
	r.ResourceKey = resourceKey(r.Spec, "https://a.test/")
	data := make([]byte, fetch.ChunkSize)
	data[0] = 42
	if err := file.Truncate(r.Size); err != nil {
		t.Fatal(err)
	}
	if _, err := file.WriteAt(data, 0); err != nil {
		t.Fatal(err)
	}
	if err := file.Sync(); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(data)
	r = r.WithChunks([]checkpoint.Chunk{{Index: 0, SHA256: digest}, {Index: 1, SHA256: digest}})
	j := newJob(r, 1)
	j.recount()
	result := probe.Result{Mode: "range", Size: r.Size, ETag: r.ETag}
	original := availableBytes
	defer func() { availableBytes = original }()
	const margin = 4 << 20
	free := uint64(r.Size - fetch.ChunkSize + margin - 1)
	availableBytes = func(dir string) (uint64, error) {
		if dir != filepath.Dir(file.Name()) {
			t.Errorf("wrong volume: %s", dir)
		}
		return free, nil
	}
	if f := e.prepare(t.Context(), j, file, result, r.ResourceKey); f == nil || f.Code != "DISK_FULL" {
		t.Fatal("credited unverified bytes", f)
	}
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	credit := allocatedBytes(info, fetch.ChunkSize)
	if credit < 0 || credit > fetch.ChunkSize {
		t.Fatal("invalid credit", credit)
	}
	free = uint64(r.Size - credit + margin)
	if f := e.prepare(t.Context(), j, file, result, r.ResourceKey); f != nil || j.bytes != fetch.ChunkSize || j.record.Has(1) {
		t.Fatal(f, j.snapshot())
	}
}

func TestNoMirrorForLocalOrProtocolFailure(t *testing.T) {
	for _, tc := range []struct{ mode, code string }{
		{"checkpoint", "DISK_FULL"}, {"write", "IO"}, {"probe encoding", "RANGE_INVALID"},
		{"transfer encoding", "RANGE_INVALID"}, {"overlong", "RANGE_INVALID"}, {"auth", "AUTH_EXPIRED"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			e := testEngine(t)
			e.save = func(r *checkpoint.Record, f *os.File) error {
				if f != nil {
					switch tc.mode {
					case "checkpoint":
						return &os.PathError{Op: "sync", Err: syscall.ENOSPC}
					case "write":
						return syscall.EIO
					}
				}
				return e.store.Save(r, f)
			}
			e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
				if req.URL.Host != "primary.test" {
					t.Error("rotated on terminal failure")
				}
				probing := req.Header.Get("If-Range") == ""
				if !probing && tc.mode == "auth" {
					return &http.Response{StatusCode: 403, Body: http.NoBody}, nil
				}
				res := partialResponse(0, 0, 1, io.NopCloser(strings.NewReader("x")))
				res.Header.Set("ETag", `"tag"`)
				if probing && tc.mode == "probe encoding" || !probing && tc.mode == "transfer encoding" {
					res.Header.Set("Content-Encoding", "gzip")
				}
				if !probing && tc.mode == "overlong" {
					res.ContentLength = -1
					res.Body = io.NopCloser(strings.NewReader("xx"))
				}
				return res, nil
			})
			j, code := e.submit(ipc.Spec{JobID: testID, FileName: "result"}, ipc.Source{URL: "https://primary.test/", Mirrors: []string{"https://backup.test/"}})
			if code != "" {
				t.Fatal(code)
			}
			s := finished(t, j)
			if s.Error == nil || *s.Error != tc.code || s.CommittedBytes != 0 {
				t.Fatal(s)
			}
		})
	}
}

func TestPruneBatchRetainsOnlyFailuresAndNewest(t *testing.T) {
	state := t.TempDir()
	e, err := Open(state, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	s := e.NewSession(func(ipc.Envelope) {})
	defer s.Close()
	ids := []string{testID, otherID, "73bd5e0d-b095-4afd-a46f-2d284f69c6bc", "73bd5e0d-b095-4afd-a46f-2d284f69c6bd"}
	for _, id := range ids {
		r := paused(id, e.output)
		r.Phase = "canceled"
		j := newJob(r, 1)
		e.jobs[id] = j
		e.remember(j)
		if id != otherID {
			if err := e.save(&r, nil); err != nil {
				t.Fatal(err)
			}
		}
		s.Handle(ipc.Request{Op: "subscribe", JobID: id})
	}
	path := filepath.Join(state, otherID+".json")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(path, "block")
	if err := os.WriteFile(child, nil, 0600); err != nil {
		t.Fatal(err)
	}
	n, err := e.pruneCount(1)
	if n != 2 || err == nil || len(e.history) != 2 || e.history[0] != otherID || e.history[1] != ids[3] {
		t.Fatal(n, err, e.history)
	}
	for _, id := range ids {
		_, subscribed := s.jobs[id]
		want := id == otherID || id == ids[3]
		if (e.jobs[id] != nil) != want || subscribed != want {
			t.Fatal("incorrect registry or subscription", id)
		}
	}
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	if n, err = e.pruneCount(0); n != 2 || err != nil || len(s.jobs) != 0 {
		t.Fatal(n, err, s.jobs)
	}
}

func TestPruneBatchSerializesLazyWritersAndPreservesAppends(t *testing.T) {
	e := testEngine(t)
	add := func(id string) *job {
		r := paused(id, e.output)
		r.Phase = "canceled"
		j := newJob(r, r.SequenceEnd)
		j.lazySeq = true
		e.mu.Lock()
		e.jobs[id] = j
		e.mu.Unlock()
		e.remember(j)
		return j
	}
	first := add(testID)
	second := add(otherID)
	const thirdID = "73bd5e0d-b095-4afd-a46f-2d284f69c6bc"
	add(thirdID)
	// Hold the second writer while the first is reserved by the batch.
	second.mu.Lock()
	unlock := sync.OnceFunc(second.mu.Unlock)
	defer unlock()
	done := make(chan error, 1)
	go func() { done <- e.PruneHistory(1) }()
	deadline := time.Now().Add(3 * time.Second)
	for {
		first.mu.Lock()
		waiting := first.writing != nil
		first.mu.Unlock()
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("first writer not reserved")
		}
		time.Sleep(time.Millisecond)
	}
	reply := make(chan ipc.Reply, 1)
	s := e.NewSession(func(v ipc.Envelope) { reply <- v.(ipc.Reply) })
	defer s.Close()
	go s.Handle(ipc.Request{Op: "get", JobID: testID})
	const newestID = "73bd5e0d-b095-4afd-a46f-2d284f69c6bd"
	add(newestID)
	unlock()
	if err := receive(t, done); err != nil {
		t.Fatal(err)
	}
	if r := receive(t, reply); r.Error != "NOT_FOUND" {
		t.Fatal("lazy read resurrected checkpoint", r)
	}
	if len(e.history) != 1 || e.history[0] != newestID {
		t.Fatal("lost concurrent completion", e.history)
	}
	if records, err := e.store.Load(); err != nil || len(records) != 0 {
		t.Fatal(records, err)
	}
}
