package queue

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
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
			r.Mark(0)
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
		if j == nil || j.seq != seq+1 || j.record.SequenceEnd <= j.seq {
			t.Fatal("reused reservation", j)
		}
		seq = j.record.SequenceEnd
		var reply ipc.Reply
		session := e.NewSession(func(v ipc.Envelope) { reply = v.(ipc.Reply) })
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
	injected := errors.New("checkpoint failed")
	e.save = func(*checkpoint.Record, *os.File) error { return injected }
	if err := e.emit(j, true); !errors.Is(err, injected) {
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
	if failure := e.transfer(ctx, other, ipc.Source{}, "", probe.Result{}); failure != nil {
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
	r.Mark(0)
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
	data, err := os.ReadFile(filepath.Join(output, r.Spec.FileName))
	if err != nil || int64(len(data)) != r.Size || string(data[:5]) != "first" || data[len(data)-1] != '!' {
		t.Fatal("published data mismatch", err)
	}
}
