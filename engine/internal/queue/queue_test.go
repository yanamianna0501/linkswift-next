package queue

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

const testID = "b9602f16-54e0-4485-8453-d861f90f5d5f"
const testDigest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

func TestOrderedSubscriptionRespectsAfterSeq(t *testing.T) {
	e, err := Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	j := newJob(checkpoint.Record{
		Spec:  ipc.Spec{JobID: testID, FileName: "safe.bin", Provider: "mockdrive"},
		Phase: "downloading", Mode: "stream", Size: -1, SequenceEnd: sequenceBlock,
	}, 10)
	e.jobs[testID] = j
	var received []ipc.Envelope
	s := e.NewSession(func(event ipc.Envelope) { received = append(received, event) })
	defer s.Close()
	s.Handle(ipc.Request{V: 1, ID: testID, Op: "subscribe", JobID: testID, AfterSeq: 11})
	j.mu.Lock()
	e.emit(j, true)
	e.emit(j, false) // Suppressed by the transfer progress limit.
	e.emit(j, true)  // Immediate phase-driven emission crosses the requested sequence.
	j.mu.Unlock()
	if len(received) != 2 {
		t.Fatalf("received %d envelopes, expected reply followed by one event", len(received))
	}
	if reply, ok := received[0].(ipc.Reply); !ok || reply.Snapshot == nil || reply.Snapshot.Seq != 10 {
		t.Fatalf("invalid subscription reply: %v", received[0])
	}
	if event, ok := received[1].(ipc.Event); !ok || event.Snapshot.Seq != 12 {
		t.Fatalf("invalid first subscription event: %v", received[1])
	}
}

func TestRecoveryAfterAtomicPublication(t *testing.T) {
	state, downloads := t.TempDir(), t.TempDir()
	e, err := Open(state, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	downloads, err = resolveSaveDir(downloads)
	if err != nil {
		t.Fatal(err)
	}
	staging, err := e.stagingDir(downloads, true)
	if err != nil {
		t.Fatal(err)
	}
	part := filepath.Join(staging, testID+".part")
	if err := os.WriteFile(part, nil, 0600); err != nil {
		t.Fatal(err)
	}
	record := checkpoint.Record{
		Spec:    ipc.Spec{JobID: testID, FileName: "done.bin", Provider: "mockdrive", RelativePath: "Course/Week1"},
		SaveDir: downloads,
		Phase:   "verifying", Mode: "range", Size: 0, SequenceEnd: sequenceBlock, Digest: testDigest, PublishName: "done.bin",
	}
	dest, err := destinationDir(downloads, record.Spec.RelativePath, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.store.Save(&record, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(part, filepath.Join(dest, record.PublishName)); err != nil {
		t.Fatal(err)
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	e, err = Open(state, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	got := e.jobs[testID].snapshot()
	if got.Phase != "completed" || got.SHA256 == nil || *got.SHA256 != testDigest {
		t.Fatalf("publication was not recovered: %+v", got)
	}
	if _, err := os.Stat(part); !os.IsNotExist(err) {
		t.Fatalf("staging file still exists: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, record.PublishName)); err != nil {
		t.Fatal(err)
	}
}

func TestPublicationPreservesExistingFile(t *testing.T) {
	downloads := t.TempDir()
	e, err := Open(t.TempDir(), downloads)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	const name = "downloads.bin"
	dest, err := destinationDir(e.output, "Course/Week1", true)
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(dest, name)
	if err := os.WriteFile(original, []byte("already there"), 0600); err != nil {
		t.Fatal(err)
	}
	staging, err := e.stagingDir(e.output, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staging, testID+".part"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	j := newJob(checkpoint.Record{
		Spec:    ipc.Spec{JobID: testID, FileName: name, Provider: "mockdrive", RelativePath: "Course/Week1"},
		SaveDir: e.output,
		Phase:   "verifying", Mode: "range", Size: 0, SequenceEnd: sequenceBlock,
	}, 1)
	if failure := e.publish(e.ctx, j, testDigest); failure != nil {
		t.Fatal(failure)
	}
	if contents, err := os.ReadFile(original); err != nil || string(contents) != "already there" {
		t.Fatalf("original changed: %q, %v", contents, err)
	}
	if contents, err := os.ReadFile(filepath.Join(dest, "downloads (1).bin")); err != nil || len(contents) != 0 {
		t.Fatalf("collision result = %q, %v", contents, err)
	}
}

func TestSubmitRejectsInvalidDestinations(t *testing.T) {
	e, err := Open(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	file := filepath.Join(t.TempDir(), "regular-file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ root, relative, code string }{
		{"relative", "", "INVALID"},
		{e.output + "/../outside", "", "INVALID"},
		{"", "Course/../outside", "INVALID"},
		{"", "Course\\NUL.txt", "INVALID"},
		{"", ".linkswift-parts/overlap", "INVALID"},
		{file, "", "IO"},
	} {
		spec := ipc.Spec{JobID: testID, FileName: "file.bin", SaveDir: tc.root, RelativePath: tc.relative}
		if _, code := e.submit(spec, ipc.Source{URL: "https://example.invalid/"}); code != tc.code {
			t.Errorf("submit(%q, %q) = %q, want %q", tc.root, tc.relative, code, tc.code)
		}
	}
	if runtime.GOOS != "windows" {
		outside := t.TempDir()
		if err := os.Symlink(outside, filepath.Join(e.output, "redirect")); err != nil {
			t.Fatal(err)
		}
		spec := ipc.Spec{JobID: testID, FileName: "file.bin", RelativePath: "redirect/child"}
		if _, code := e.submit(spec, ipc.Source{URL: "https://example.invalid/"}); code != "IO" {
			t.Fatalf("redirected submit = %q, want IO", code)
		}
		if _, err := os.Stat(filepath.Join(outside, "child")); !os.IsNotExist(err) {
			t.Fatalf("unexpected redirected directory: %v", err)
		}
	}
}

func TestLegacyCheckpointPinsDefaultOnRecovery(t *testing.T) {
	state, downloads := t.TempDir(), t.TempDir()
	store, err := checkpoint.Open(state)
	if err != nil {
		t.Fatal(err)
	}
	record := checkpoint.Record{
		Spec: ipc.Spec{JobID: testID, FileName: "legacy.bin"}, Phase: "paused", Mode: "unknown", Size: -1,
	}
	if err := store.Save(&record, nil); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	first, err := Open(state, downloads)
	if err != nil {
		t.Fatal(err)
	}
	want := first.output
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := Open(state, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if got := second.jobs[testID].snapshot().SaveDir; got != want {
		t.Fatalf("restored saveDir = %q, want %q", got, want)
	}
}

type testTransport func(*http.Request) (*http.Response, error)

func (f testTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestPausedJobsResumeToTheirOriginalDirectories(t *testing.T) {
	state, defaults, custom := t.TempDir(), t.TempDir(), t.TempDir()
	e, err := Open(state, defaults)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = e.Close() }()
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		<-req.Context().Done()
		return nil, req.Context().Err()
	})
	var reply ipc.Reply
	request := func(s *Session, req ipc.Request) {
		t.Helper()
		req.V, req.ID = 1, testID
		s.Handle(req)
		if !reply.OK || reply.Snapshot == nil {
			t.Fatalf("%s failed: %+v", req.Op, reply)
		}
	}
	src := ipc.Source{URL: "https://example.invalid/"}
	specs := []ipc.Spec{
		{JobID: testID, FileName: "lesson.bin", RelativePath: "Course/Week1"},
		{JobID: "a0000000-0000-4000-8000-000000000001", FileName: "lesson.bin", SaveDir: custom, RelativePath: "Course\\Week1"},
	}
	onReply := func(v ipc.Envelope) { reply = v.(ipc.Reply) }
	s := e.NewSession(onReply)
	for _, spec := range specs {
		request(s, ipc.Request{Op: "submit", Spec: &spec, Source: &src})
		request(s, ipc.Request{Op: "pause", JobID: spec.JobID})
		deadline := time.Now().Add(5 * time.Second)
		for reply.Snapshot.Phase != "paused" {
			if time.Now().After(deadline) {
				t.Fatalf("pause stalled in %q", reply.Snapshot.Phase)
			}
			time.Sleep(time.Millisecond)
			request(s, ipc.Request{Op: "get", JobID: spec.JobID})
		}
	}
	s.Close()
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	newDefault := t.TempDir()
	reopened, err := Open(state, newDefault)
	if err != nil {
		t.Fatal(err)
	}
	e = reopened
	const contents = "fixture contents"
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK, Header: make(http.Header), Request: req,
			Body: io.NopCloser(strings.NewReader(contents)), ContentLength: int64(len(contents)),
		}, nil
	})
	s = e.NewSession(onReply)
	defer s.Close()
	for _, spec := range specs {
		request(s, ipc.Request{Op: "resume", JobID: spec.JobID, Source: &src})
		j := e.jobs[spec.JobID]
		j.mu.Lock()
		run := j.result
		j.mu.Unlock()
		if run != nil {
			receive(t, run.done)
		}
		request(s, ipc.Request{Op: "get", JobID: spec.JobID})
		if reply.Snapshot.Phase != "completed" {
			t.Fatalf("resume ended with %+v", reply.Snapshot)
		}
	}
	for _, root := range []string{defaults, custom} {
		got, err := os.ReadFile(filepath.Join(root, "Course", "Week1", "lesson.bin"))
		if err != nil || string(got) != contents {
			t.Fatalf("published contents under %q = %q, %v", root, got, err)
		}
	}
	if _, err := os.Stat(filepath.Join(newDefault, "Course")); !os.IsNotExist(err) {
		t.Fatalf("unexpected result under the new default: %v", err)
	}
}
