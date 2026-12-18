package queue

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
)

func receive[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case item := <-ch:
		return item
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for scheduled work")
		var empty T
		return empty
	}
}

func TestSchedulerCeilings(t *testing.T) {
	s := newScheduler()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	jobs, origins := map[string]int{}, map[string]int{}
	var total int
	arrived := make(chan struct{}, 64)
	var wg sync.WaitGroup
	for job := range 9 {
		for call := range 6 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				id, origin := fmt.Sprint(job), fmt.Sprint(job%3)
				s.do(ctx, id, origin, func() {
					mu.Lock()
					total++
					jobs[id]++
					origins[origin]++
					if total > globalLimit || jobs[id] > jobLimit || origins[origin] > policy.PerOrigin {
						t.Errorf("limits exceeded at job %d call %d: global=%d, origin=%d, job=%d",
							job, call, total, origins[origin], jobs[id])
					}
					mu.Unlock()
					arrived <- struct{}{}
					<-ctx.Done()
					mu.Lock()
					total--
					jobs[id]--
					origins[origin]--
					mu.Unlock()
				})
			}()
		}
	}
	for range globalLimit {
		receive(t, arrived)
	}
	cancel()
	wg.Wait()
	if s.active != 0 || s.ready.Len() != 0 {
		t.Fatalf("cancellation leaked scheduler entries: active %d, ready %d", s.active, s.ready.Len())
	}
}

func TestSchedulerRoundRobin(t *testing.T) {
	s := newScheduler()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := make(chan string, globalLimit)
	release := make(chan struct{})
	for i := range globalLimit {
		go s.do(ctx, fmt.Sprint(i), "", func() {
			started <- "block"
			select {
			case <-release:
			case <-ctx.Done():
			}
		})
	}
	for range globalLimit {
		receive(t, started)
	}
	for i, id := range []string{"A", "A", "B", "C"} {
		go s.do(ctx, id, "", func() {
			started <- id
			<-ctx.Done()
		})
		deadline := time.Now().Add(4 * time.Second)
		for {
			s.mu.Lock()
			queued := 0
			for _, e := range s.pending {
				queued += len(e.Value.(*readyJob).attempts)
			}
			s.mu.Unlock()
			if queued == i+1 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("scheduler did not queue work")
			}
			time.Sleep(time.Millisecond)
		}
	}
	for _, want := range []string{"A", "B", "C", "A"} {
		select {
		case release <- struct{}{}:
		case <-time.After(4 * time.Second):
			t.Fatal("could not release a blocking attempt")
		}
		if got := receive(t, started); got != want {
			t.Fatalf("schedule ran %s, want %s", got, want)
		}
	}
}

func TestRetryBackoffReleasesJobSlotsAndCancels(t *testing.T) {
	e := &Engine{slots: newScheduler()}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	attempts := make(chan struct{}, 2*jobLimit)
	done := make(chan *fetch.Failure, jobLimit)
	for range jobLimit {
		go func() {
			done <- e.retry(ctx, "same-job", "same-origin", func() *fetch.Failure {
				attempts <- struct{}{}
				return &fetch.Failure{Code: "RETRY_EXHAUSTED", Retry: true, After: time.Hour}
			})
		}()
	}
	for range jobLimit {
		receive(t, attempts)
	}
	fresh := make(chan struct{})
	go e.slots.do(ctx, "same-job", "same-origin", func() { close(fresh) })
	receive(t, fresh)
	cancel()
	for range jobLimit {
		receive(t, done)
	}
	if len(attempts) != 0 {
		t.Fatal("a retry ran during Retry-After")
	}
}

func TestSharedOriginCooldown(t *testing.T) {
	s := newScheduler()
	release := s.acquire(t.Context(), "first", "a", nil)
	until := s.retryAt("a", &fetch.Failure{RateLimited: true, After: 400 * time.Millisecond}, 1)
	if next := s.retryAt("a", &fetch.Failure{RateLimited: true}, 1); next.Before(until) {
		t.Fatal("shorter cooldown replaced a shared deadline")
	}
	release()
	started := make(chan time.Time, 1)
	go s.do(t.Context(), "second", "a", func() { started <- time.Now() })
	s.do(t.Context(), "other", "b", func() {
		if !time.Now().Before(until) {
			t.Error("another origin blocked by cooldown")
		}
	})
	if receive(t, started).Before(until) {
		t.Fatal("same origin dispatched before cooldown")
	}
}

func TestOriginFileAdmissionAndCancellation(t *testing.T) {
	s := newScheduler()
	files := make(chan struct{}, globalLimit)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	for i := range policy.PerOrigin {
		release := s.acquire(ctx, fmt.Sprint(i), "busy", files)
		if release == nil {
			t.Fatal("failed initial admission")
		}
		release()
	}
	waiter, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan func(), 1)
	go func() { done <- s.acquire(waiter, "waiting", "busy", files) }()
	for {
		s.mu.Lock()
		queued := s.waitingOriginFiles["busy"] != nil
		s.mu.Unlock()
		if queued {
			break
		}
		select {
		case <-done:
			t.Fatal("origin file limit exceeded")
		case <-ctx.Done():
			t.Fatal("probe never queued")
		case <-time.After(time.Millisecond):
		}
	}
	release := s.acquire(ctx, "unrelated", "other", files)
	if release == nil {
		t.Fatal("unrelated origin was starved")
	}
	release()
	s.releaseFile(files, "other")
	stop()
	if receive(t, done) != nil {
		t.Fatal("canceled probe was admitted")
	}
	for range policy.PerOrigin {
		s.releaseFile(files, "busy")
	}
	if len(files) != 0 || len(s.fileUsers) != 0 || len(s.waitingOriginFiles) != 0 || len(s.pending) != 0 {
		t.Fatal("stale file reservation")
	}
}

func TestCDNCooldownRechecksReadyJobsAndPinnedRoutes(t *testing.T) {
	s := newScheduler()
	s.configure(policy.Limits{Global: 1, Job: 1, Origin: 2})
	const cdn = "https://cdn.example.org:443"
	const sibling = "https://sibling.example.org:443"
	defer s.route("pinned", sibling, cdn+"/file?token=secret")()
	s.route("warm", "known", cdn+"/file")()
	s.route("different", sibling, "https://other.example.org/file")()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	release := s.acquire(ctx, "first", "entry", nil)
	started := make(chan time.Time, 4)
	for job, entry := range map[string]string{"direct": cdn, "pinned": sibling, "fresh": "known", "same": "entry"} {
		go s.do(ctx, job, entry, func() { started <- time.Now() })
	}
	for {
		s.mu.Lock()
		n := s.ready.Len()
		s.mu.Unlock()
		if n == cap(started) {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("jobs never queued")
		}
		time.Sleep(time.Millisecond)
	}
	until := s.retryAt("entry", &fetch.Failure{RateLimited: true, EffectiveOrigin: cdn, After: 400 * time.Millisecond}, 1)
	if shorter := s.retryAt("entry", &fetch.Failure{RateLimited: true, EffectiveOrigin: cdn}, 1); shorter.Before(until) {
		t.Fatal("deadline shortened")
	}
	release()
	s.do(ctx, "unrelated", sibling, func() {
		if !time.Now().Before(until) {
			t.Error("another CDN was blocked")
		}
	})
	for range cap(started) {
		if receive(t, started).Before(until) {
			t.Fatal("ready job ignored shared cooldown")
		}
	}
}
