package queue

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/probe"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

func TestTailWidthExcludesCommittedAndClaimedChunks(t *testing.T) {
	p := rangePlan{count: 1024, cursor: 1016, window: rangeWindow{limit: jobLimit, good: jobLimit, rate: 128 << 20}}
	j := &job{committed: 1008, inFlight: make(map[int64]bool)}
	for i := int64(1008); i < 1016; i++ {
		j.inFlight[i] = true
	}
	for i := int64(1016); i < 1024; i++ {
		work, ok := p.take(j, time.Now())
		if !ok || work.index != i || work.chunks != 1 {
			t.Fatal("oversized tail", work)
		}
		j.inFlight[i] = true
	}
}

func partialResponse(start, end, size int64, body io.ReadCloser) *http.Response {
	h := make(http.Header)
	h.Set("Content-Range", fetch.ContentRange(start, end, size))
	return &http.Response{StatusCode: 206, Header: h, ContentLength: end - start + 1, Body: body}
}

type cancelAfterCheck struct {
	context.Context
	cancel context.CancelFunc
}

func (c cancelAfterCheck) Err() error {
	// Cancel just after the coordinator samples a live context. A second
	// Err check would now send it into a drain with no remaining sender.
	err := c.Context.Err()
	c.cancel()
	return err
}

func TestCancelWithOnlyDelayedRangeRetry(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	plan := rangePlan{
		window:  rangeWindow{limit: 1},
		pending: []rangeWork{{chunks: 1, attempt: 2, due: time.Now().Add(time.Minute)}},
	}
	results := make(chan rangeOutcome)
	defer close(results)
	exited := make(chan bool, 1)
	go func() {
		_, done := plan.wait(cancelAfterCheck{ctx, cancel}, nil, time.Time{}, results)
		exited <- done
	}()
	select {
	case done := <-exited:
		if !done || ctx.Err() != context.Canceled {
			t.Fatal("coordinator did not exit on cancellation")
		}
	case <-time.After(time.Second):
		t.Fatal("cancellation waited for a nonexistent worker")
	}
}

func TestInterruptedRangeRetainsOnlyWholeUnits(t *testing.T) {
	for _, mode := range []string{"disconnect", "pause"} {
		t.Run(mode, func(t *testing.T) {
			e := testEngine(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			r := paused(testID, e.output)
			r.Phase, r.Size = "downloading", 3*fetch.ChunkSize
			j := newJob(r, 1)
			f, err := os.CreateTemp(e.output, "part")
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			if err := f.Truncate(r.Size); err != nil {
				t.Fatal(err)
			}
			data := bytes.Repeat([]byte{42}, int(fetch.ChunkSize)+10)
			e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
				var reader io.Reader = bytes.NewReader(data)
				if mode == "pause" {
					reader = io.MultiReader(reader, waitCancel{req.Context()})
				}
				return partialResponse(0, r.Size-1, r.Size, io.NopCloser(reader)), nil
			})
			ch := make(chan rangeOutcome, 1)
			owner := &rangeOwner{cancel: cancel, length: r.Size}
			go e.downloadRange(ctx, testID, "example.org", ipc.Source{URL: "https://example.org/"}, f,
				probe.Result{Size: r.Size, ETag: r.ETag}, rangeWork{index: 0, chunks: 3, attempt: 1}, owner, ch)
			b := rangeBatch{pipeline: verify.Start(t.Context(), f)}
			defer b.pipeline.Close()
			unit := receive(t, ch)
			if !unit.partial || unit.index != 0 || unit.chunks != 1 {
				t.Fatal(unit)
			}
			b.add(checkpoint.Chunk{Index: unit.index, SHA256: unit.digest})
			if failure := e.flush(j, f, &b); failure != nil {
				t.Fatal(failure)
			}
			if mode == "pause" {
				cancel()
			}
			suffix := receive(t, ch)
			if suffix.partial || suffix.failure == nil || suffix.index != 1 || suffix.chunks != 2 {
				t.Fatal(suffix)
			}
			durable, err := e.store.Load()
			if err != nil || len(durable) != 1 || !durable[0].Has(0) || durable[0].Has(1) || j.bytes != fetch.ChunkSize {
				t.Fatal(err, durable)
			}
		})
	}
}

type waitCancel struct{ context.Context }

func (r waitCancel) Read([]byte) (int, error) { <-r.Done(); return 0, r.Err() }

type trackedBody struct {
	io.Reader
	release func()
}

func (b trackedBody) Close() error { b.release(); return nil }

func TestStragglerDrainsBeforeSuffixIsReassigned(t *testing.T) {
	e := testEngine(t)
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	const count = 4
	r := paused(testID, e.output)
	r.Phase, r.Size = "downloading", count*fetch.ChunkSize
	j := newJob(r, 1)
	f, err := os.CreateTemp(e.output, "part")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := f.Truncate(r.Size); err != nil {
		t.Fatal(err)
	}
	pipeline := verify.Start(ctx, f)
	defer pipeline.Close()

	// Every range has distinguishable content. The slow request writes one
	// good chunk and a deliberately incorrect fragment in its next chunk.
	var mu sync.Mutex
	var active [count]bool
	var attempts [count]int
	var preempted bool
	slowFirst, slowLast := -1, -1
	// Share the payload across chunks to keep memory independent of file size.
	payload := bytes.Repeat([]byte{0xaa}, int(fetch.ChunkSize)-1)
	hash := sha256.New()
	for i := range count {
		hash.Write([]byte{byte(i + 1)})
		hash.Write(payload)
	}
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		var start, end int64
		if _, err := fmt.Sscanf(req.Header.Get("Range"), "bytes=%d-%d", &start, &end); err != nil {
			return nil, err
		}
		first, last := int(start/fetch.ChunkSize), int(end/fetch.ChunkSize)
		mu.Lock()
		defer mu.Unlock()
		slow := last-first >= 2 && slowFirst < 0
		if slow {
			slowFirst, slowLast = first, last
		}
		var readers []io.Reader
		for i := first; i <= last; i++ {
			if active[i] {
				t.Errorf("simultaneous ownership of %d", i)
			}
			active[i] = true
			attempts[i]++
			readers = append(readers, io.MultiReader(bytes.NewReader([]byte{byte(i + 1)}), bytes.NewReader(payload)))
		}
		if slow {
			readers = []io.Reader{readers[0], bytes.NewReader(make([]byte, 256<<10)), waitCancel{req.Context()}}
		}
		body := trackedBody{io.MultiReader(readers...), func() {
			mu.Lock()
			defer mu.Unlock()
			if slow {
				preempted = req.Context().Err() != nil && ctx.Err() == nil
			}
			for i := first; i <= last; i++ {
				active[i] = false
			}
		}}
		return partialResponse(start, end, r.Size, body), nil
	})
	result := probe.Result{Size: r.Size, ETag: r.ETag, Mode: r.Mode}
	// Start one known multi-unit request. Advance the preemption clock
	// only after the full prefix is visible, independently of disk speed.
	source := ipc.Source{URL: "https://example.org/file"}
	attempt, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	owner := &rangeOwner{length: r.Size, cancel: func() { stop(errPreempted) }}
	outcomes := make(chan rangeOutcome, count)
	go e.downloadRange(attempt, testID, "example.org", source, f, result, rangeWork{chunks: count, attempt: 1}, owner, outcomes)
	var prefix rangeOutcome
	select {
	case prefix = <-outcomes:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if !prefix.partial || prefix.index != 0 || prefix.chunks != 1 {
		t.Fatal(prefix)
	}
	window := rangeWindow{limit: jobLimit, rate: 128 << 20}
	window.preempt(map[*rangeOwner]bool{owner: true}, owner.began.Load().Add(time.Second))
	suffix := receive(t, outcomes)
	if !suffix.preempted || suffix.index != 1 || suffix.chunks != count-1 {
		t.Fatal(suffix)
	}
	batch := rangeBatch{pipeline: pipeline}
	batch.add(checkpoint.Chunk{Index: prefix.index, SHA256: prefix.digest})
	if failure := e.flush(j, f, &batch); failure != nil {
		t.Fatal(failure)
	}
	failure := e.ranges(ctx, j, source, "example.org", &partLease{file: f, pipeline: pipeline}, result, window)
	if failure != nil || ctx.Err() != nil || !preempted || j.committed != count {
		t.Fatal(failure, ctx.Err(), slowFirst, preempted, j.committed)
	}
	for i, n := range attempts {
		want := 1
		if i > slowFirst && i <= slowLast {
			want = 2
		}
		if active[i] || n != want {
			t.Fatalf("chunk %d attempts %d want %d", i, n, want)
		}
	}
	if digest, err := pipeline.Finish(r.Size); err != nil || digest != fmt.Sprintf("%x", hash.Sum(nil)) {
		t.Fatal("corrupt suffix", digest, err)
	}
}

func TestOversizedRangeRollsBackDurableAndStagedUnits(t *testing.T) {
	e := testEngine(t)
	r := paused(testID, e.output)
	r.Phase, r.Size = "downloading", 32*fetch.ChunkSize
	j := newJob(r, 1)
	file, err := os.CreateTemp(e.output, "part")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := file.Truncate(r.Size); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	pipeline := verify.Start(ctx, file)
	defer pipeline.Close()
	durable := make(chan struct{})
	var once sync.Once
	e.save = func(next *checkpoint.Record, f *os.File) error {
		if err := e.store.Save(next, f); err != nil {
			return err
		}
		if next.Has(0) {
			once.Do(func() { close(durable) })
		}
		return nil
	}
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("Range") != "bytes=0-16777215" {
			<-req.Context().Done()
			return nil, req.Context().Err()
		}
		reader, writer := io.Pipe()
		go func() {
			defer writer.Close()
			block := make([]byte, fetch.ChunkSize)
			if _, err := writer.Write(block); err != nil {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-durable:
			}
			for range 3 {
				if _, err := writer.Write(block); err != nil {
					return
				}
			}
			writer.Write([]byte{1})
		}()
		res := partialResponse(0, 4*fetch.ChunkSize-1, r.Size, reader)
		res.ContentLength = -1
		return res, nil
	})
	result := probe.Result{Mode: "range", Size: r.Size, ETag: r.ETag}
	f := e.ranges(ctx, j, ipc.Source{URL: "https://example.org/"}, "origin", &partLease{file: file, pipeline: pipeline}, result, rangeWindow{limit: jobLimit, good: jobLimit, rate: 64 << 20})
	if f == nil || f.Code != "RANGE_INVALID" || j.bytes != 0 || j.committed != 0 {
		t.Fatal(f, j.snapshot())
	}
	records, err := e.store.Load()
	if err != nil || len(records) != 1 {
		t.Fatal(err, records)
	}
	for i := int64(0); i < 4; i++ {
		if records[0].Has(i) || j.record.Has(i) {
			t.Fatal("retained invalid unit", i)
		}
	}
}

func TestPreemptionRequiresCancellationFailure(t *testing.T) {
	for _, genuine := range []bool{false, true} {
		e := testEngine(t)
		ctx, stop := context.WithCancelCause(t.Context())
		e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
			stop(errPreempted)
			if genuine {
				return nil, io.ErrUnexpectedEOF
			}
			return nil, context.Cause(req.Context())
		})
		outcomes := make(chan rangeOutcome, 1)
		e.downloadRange(ctx, testID, "origin", ipc.Source{URL: "https://example.org/"}, nil,
			probe.Result{Size: 1}, rangeWork{chunks: 1, attempt: fetch.Attempts}, &rangeOwner{length: 1}, outcomes)
		out := receive(t, outcomes)
		if out.preempted == genuine || out.failure == nil || !out.failure.Retry {
			t.Fatal("misclassified preemption", out)
		}
		if genuine {
			j := newJob(paused(testID, e.output), 1)
			var plan rangePlan
			if plan.failed(j, out) == nil || len(plan.pending) != 0 {
				t.Fatal("transient failure escaped retry budget")
			}
		}
	}
}

type finalReadOnCancel struct {
	ctx   context.Context
	ready chan struct{}
}

func (r finalReadOnCancel) Read(buf []byte) (int, error) {
	close(r.ready)
	<-r.ctx.Done()
	buf[0] = 'x'
	return 1, r.ctx.Err()
}

func TestDrainedWriteErrorStopsRotation(t *testing.T) {
	e := testEngine(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	r := paused(testID, e.output)
	r.Size = fetch.ChunkSize + 1
	j := newJob(r, 1)
	path := e.output + "/readonly"
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	ready := make(chan struct{})
	e.client.Transport = testTransport(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("Range") == "bytes=0-4194303" {
			select {
			case <-ready:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			return &http.Response{StatusCode: 404, Body: http.NoBody}, nil
		}
		return partialResponse(fetch.ChunkSize, fetch.ChunkSize, r.Size, io.NopCloser(finalReadOnCancel{req.Context(), ready})), nil
	})
	f := e.ranges(ctx, j, ipc.Source{URL: "https://example.org/"}, "origin", &partLease{file: file, rotate: true},
		probe.Result{Mode: "range", Size: r.Size, ETag: r.ETag}, rangeWindow{limit: 2})
	if ctx.Err() != nil || f == nil || f.Code != "IO" || f.CanFailover() {
		t.Fatal(ctx.Err(), f)
	}
}

type sequentialPart struct {
	io.ReaderAt
	next int64
}

func (r *sequentialPart) ReadAt(buf []byte, offset int64) (int, error) {
	if offset != r.next {
		return 0, fmt.Errorf("verification read at %d, want %d", offset, r.next)
	}
	n, err := r.ReaderAt.ReadAt(buf, offset)
	r.next += int64(n)
	return n, err
}

func TestBackoffNeverRereadsHashedPrefix(t *testing.T) {
	e := testEngine(t)
	data := bytes.Repeat([]byte{0xa7}, int(fetch.ChunkSize)+23)
	r := paused(testID, e.output)
	r.Size = int64(len(data))
	r.Mark(0)
	j := newJob(r, 1)
	path, err := e.partPath(&r, false)
	if err != nil {
		t.Fatal(err)
	}
	f, err := openPart(e.output, path, false)
	if err != nil {
		t.Fatal(err)
	}
	p := &partLease{file: f, dir: e.output, path: path, id: testID, held: true}
	defer func() {
		if p.file != nil {
			p.file.Close()
		}
		if p.held {
			e.slots.releaseFile(e.files, "")
		}
	}()
	e.files <- struct{}{}
	if _, err := f.Write(data); err != nil {
		t.Fatal(err)
	}
	reader := &sequentialPart{ReaderAt: f}
	p.pipeline = verify.Start(t.Context(), reader)
	p.pipeline.Advance(fetch.ChunkSize)
	if err := e.backoff(t.Context(), p, time.Now().Add(longBackoff+100*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if p.file == f || p.pipeline != nil || reader.next != fetch.ChunkSize {
		t.Fatal("did not drain and reopen", reader.next)
	}
	// Keep the cursor across the actual close/reopen. A read at byte zero
	// (or anywhere before the first uncommitted chunk) fails immediately.
	reader.ReaderAt = p.file
	batch := resumeBatch(t.Context(), reader, j, p.saved)
	defer batch.pipeline.Close()
	got, err := batch.pipeline.Finish(r.Size)
	if err != nil || got != fmt.Sprintf("%x", sha256.Sum256(data)) || reader.next != r.Size {
		t.Fatal(got, err, reader.next)
	}

	// A cleared bit must discard the saved digest, even with the same
	// descriptor and size. Simulate the replacement chunk before Finish.
	j.record.Forget(0)
	reader.next = 0
	batch = resumeBatch(t.Context(), reader, j, p.saved)
	defer batch.pipeline.Close()
	data[0]++
	if _, err := p.file.WriteAt(data[:1], 0); err != nil {
		t.Fatal(err)
	}
	j.record.Mark(0)
	batch.advance(j)
	got, err = batch.pipeline.Finish(r.Size)
	if err != nil || got != fmt.Sprintf("%x", sha256.Sum256(data)) || reader.next != r.Size {
		t.Fatal("reused invalid prefix", got, err, reader.next)
	}
}
