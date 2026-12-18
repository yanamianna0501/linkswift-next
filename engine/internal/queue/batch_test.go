package queue

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

func TestRangeBatchPublishesOnlyDurableChunksInOrder(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Phase, r.Size = "downloading", 2*fetch.ChunkSize+1
	j := newJob(r, 1)
	f, err := os.CreateTemp(e.output, "part")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := f.Truncate(r.Size); err != nil {
		t.Fatal(err)
	}
	data := bytes.Repeat([]byte{0xab}, int(r.Size))
	if _, err := f.WriteAt(data[fetch.ChunkSize:], fetch.ChunkSize); err != nil {
		t.Fatal(err)
	}
	b := rangeBatch{pipeline: verify.Start(t.Context(), f)}
	defer b.pipeline.Close()
	saves := 0
	e.save = func(record *checkpoint.Record, part *os.File) error {
		saves++
		if part != f || !record.Has(1) || !record.Has(2) {
			t.Fatal("partial batch or missing data sync")
		}
		return e.store.Save(record, part)
	}
	for _, idx := range []int64{2, 1} {
		j.inFlight[idx] = true
		b.add(checkpoint.Chunk{Index: idx, SHA256: sha256.Sum256(data[idx*fetch.ChunkSize : min((idx+1)*fetch.ChunkSize, r.Size)])})
	}
	if j.snapshot().CommittedBytes != 0 || j.record.Has(2) || b.deadline.IsZero() {
		t.Fatal("progress was visible before the checkpoint")
	}
	if failure := e.flush(j, f, &b); failure != nil || saves != 1 || j.bytes != fetch.ChunkSize+1 ||
		j.committed != 2 || len(j.inFlight) != 0 || b.prefix != 0 || !b.deadline.IsZero() {
		t.Fatal("unexpected out-of-order commit", failure, saves, j.snapshot(), b.prefix)
	}
	if _, err := f.WriteAt(data[:fetch.ChunkSize], 0); err != nil {
		t.Fatal(err)
	}
	b.add(checkpoint.Chunk{Index: 0, SHA256: sha256.Sum256(data[:fetch.ChunkSize])})
	if failure := e.flush(j, f, &b); failure != nil || b.prefix != 3 || j.bytes != r.Size {
		t.Fatal("failed to bridge the gap", failure, b.prefix, j.bytes)
	}
	if digest, err := b.pipeline.Finish(r.Size); err != nil || digest != fmt.Sprintf("%x", sha256.Sum256(data)) {
		t.Fatal("incorrect digest", digest, err)
	}
}

func TestRangeBatchRollsBackOnSaveFailure(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Size = 4 * fetch.ChunkSize
	r.Mark(2)
	j := newJob(r, r.SequenceEnd)
	j.recount()
	b := rangeBatch{}
	b.add(checkpoint.Chunk{Index: 0})
	b.add(checkpoint.Chunk{Index: 1})
	b.add(checkpoint.Chunk{Index: 3})
	e.save = func(*checkpoint.Record, *os.File) error { return errors.New("disk full") }
	if failure := e.flush(j, nil, &b); failure == nil || failure.Code != "IO" {
		t.Fatal("ignored failed checkpoint")
	}
	if j.bytes != fetch.ChunkSize || j.committed != 1 || j.record.SequenceEnd != r.SequenceEnd ||
		!bytes.Equal(j.record.Bitmap, []byte{4}) || b.prefix != 0 || len(b.chunks) != 0 {
		t.Fatal("failed batch was partially visible", j.record, j.snapshot())
	}
}

func TestStreamRetryDiscardsOldHash(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Mode, r.Phase, r.ETag = "stream", "downloading", ""
	r.Size = fetch.ChunkSize + 5
	j := newJob(r, 1)
	f, err := os.CreateTemp(e.output, "part")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	data := bytes.Repeat([]byte("b"), int(r.Size))
	attempts := 0
	e.client.Transport = testTransport(func(*http.Request) (*http.Response, error) {
		attempts++
		body := data
		if attempts == 1 {
			body = bytes.Repeat([]byte("a"), int(fetch.ChunkSize))
		}
		return &http.Response{StatusCode: 200, ContentLength: r.Size, Body: io.NopCloser(bytes.NewReader(body))}, nil
	})
	size, p, failure := e.stream(t.Context(), j, ipc.Source{URL: "https://example.org/"}, "https://example.org", &partLease{file: f}, r.Size, nil)
	if failure != nil || p == nil {
		t.Fatal(failure)
	}
	defer p.Close()
	if digest, err := p.Finish(size); err != nil || digest != fmt.Sprintf("%x", sha256.Sum256(data)) || attempts != 2 {
		t.Fatal("retry reused stale bytes", digest, attempts, err)
	}
}

func TestControlsDuringBlockedCheckpoint(t *testing.T) {
	for _, op := range []string{"pause", "cancel"} {
		t.Run(op, func(t *testing.T) {
			e := testEngine(t)
			r := paused(testID, e.output)
			r.Phase = "downloading"
			j := newJob(r, 1)
			e.jobs[testID] = j
			blocked, release := make(chan struct{}), make(chan struct{})
			defer func() {
				select {
				case <-release:
				default:
					close(release)
				}
			}()
			e.save = func(r *checkpoint.Record, f *os.File) error {
				if f != nil {
					close(blocked)
					<-release
				}
				return e.store.Save(r, f)
			}
			e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
				h := make(http.Header)
				h.Set("Content-Range", "bytes 0-0/1")
				h.Set("ETag", r.ETag)
				return &http.Response{StatusCode: 206, ContentLength: 1, Header: h, Body: io.NopCloser(bytes.NewReader([]byte("x")))}, nil
			})
			j.mu.Lock()
			e.start(j, ipc.Source{URL: "https://example.org/file"})
			run := j.result
			j.mu.Unlock()
			receive(t, blocked)
			replies := make(chan ipc.Reply, 1)
			s := e.NewSession(func(v ipc.Envelope) { replies <- v.(ipc.Reply) })
			defer s.Close()
			for _, action := range []string{"get", op, "get"} {
				go s.Handle(ipc.Request{Op: action, JobID: testID})
				select {
				case reply := <-replies:
					if !reply.OK || reply.Snapshot.CommittedBytes != 0 || reply.Snapshot.ChunkCounts.Committed != 0 {
						t.Fatal(reply)
					}
				case <-time.After(250 * time.Millisecond):
					t.Fatal(action, "waited for disk")
				}
			}
			if durable, err := e.store.Load(); err != nil || len(durable) != 1 || durable[0].Has(0) {
				t.Fatal(durable, err)
			}
			close(release)
			receive(t, run.done)
			durable, err := e.store.Load()
			want := map[string]string{"pause": "paused", "cancel": "canceled"}[op]
			if err != nil || len(durable) != 1 || durable[0].Phase != want || durable[0].Has(0) != (op == "pause") {
				t.Fatal(durable, err)
			}
		})
	}
}
