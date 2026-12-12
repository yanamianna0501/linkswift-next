package queue

import (
	"net/http"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
)

func TestRangeWindowAdaptsToThroughputLatencyAndRetries(t *testing.T) {
	w := rangeWindow{limit: jobLimit}
	const count = int64(1024)
	if w.width(count) != 1 {
		t.Fatal("expected minimum initial range")
	}
	healthy := func() {
		for range jobLimit {
			w.observe(fetch.ChunkSize, 40*time.Millisecond, 5*time.Millisecond)
		}
	}
	healthy()
	if w.width(count) != 16 || w.width(8) != 1 || w.width(32) != 4 {
		t.Fatalf("unexpected widths: %d %d %d", w.width(count), w.width(8), w.width(32))
	}
	for range 2 {
		w.observe(fetch.ChunkSize, 2*time.Second, 600*time.Millisecond)
	}
	if w.limit != 2 || w.width(count) != 1 {
		t.Fatalf("did not reduce after congestion: %+v", w)
	}
	due := time.Now().Add(time.Second)
	w.retry(fetch.Status(&http.Response{StatusCode: 429}), due)
	w.retry(fetch.Status(&http.Response{StatusCode: 503}), due.Add(time.Minute))
	if w.limit != 1 || w.cooldown != due {
		t.Fatalf("wrong minimum or cooldown: %+v", w)
	}
	for limit := 2; limit <= jobLimit; limit++ {
		healthy()
		if w.limit != limit {
			t.Fatalf("want gradual recovery to %d, got %+v", limit, w)
		}
	}
	for range 32 {
		w.observe(fetch.ChunkSize, 2*time.Second, 10*time.Millisecond)
	}
	if w.width(count) != 1 || w.limit != jobLimit {
		t.Fatal("low bandwidth should shrink the request without penalizing concurrency")
	}
}

func TestRangePlanRespectsCommittedHolesAndCooldown(t *testing.T) {
	j := &job{}
	j.record.Mark(0)
	j.record.Mark(5)
	j.record.Mark(6)
	p := rangePlan{count: 200, window: rangeWindow{limit: jobLimit, rate: 100 << 20, good: jobLimit}}
	now := time.Now()
	first, ok := p.take(j, now)
	if !ok || first.index != 1 || first.chunks != 4 {
		t.Fatal("range crossed an existing checkpoint", first)
	}
	next, ok := p.take(j, now)
	if !ok || next.index != 7 || next.chunks != maxRangeChunks {
		t.Fatal("did not merge contiguous chunks", next)
	}
	next.due, next.attempt = now, 2
	p.pending = append(p.pending, next)
	until := now.Add(2 * time.Second)
	p.window.retry(&fetch.Failure{Retry: true, After: time.Second}, until)
	if _, ok := p.take(j, now); ok || p.wake(0, time.Time{}) != until {
		t.Fatal("retry or new work ran during Retry-After")
	}
	flush := now.Add(batchDelay)
	if p.wake(0, flush) != flush || p.wake(p.window.limit, flush) != flush {
		t.Fatal("rate limiting blocked a checkpoint")
	}
	for i := next.index; i < next.index+next.chunks; i++ {
		work, ok := p.take(j, until)
		if !ok || work.index != i || work.chunks != 1 || work.attempt != 2 {
			t.Fatal("incorrect split retry", i, work)
		}
	}
	work, ok := p.take(j, until)
	if !ok || work.index != next.index+next.chunks || work.attempt != 1 {
		t.Fatal("cursor drifted during retry", work)
	}
}
