package queue

import (
	"container/list"
	"context"
	"sort"
	"sync"
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
)

const (
	localVerifyLimit = 2
	globalLimit      = 16
	jobLimit         = 4
	maxJobLimit      = 6
	maxGlobalLimit   = 24
)

type attempt struct {
	origin  string
	files   chan struct{}
	granted chan struct{}
}

type readyJob struct {
	id       string
	attempts []*attempt
	queue    *list.List
	order    uint64
}

// Only runnable jobs rotate through ready. Each blocked group is linked
// once and promoted when the corresponding resource becomes available.
type scheduler struct {
	localVerify                      chan struct{}
	mu                               sync.Mutex
	ready, waitingFiles, waitingJobs list.List
	blocked, waitingOriginFiles      map[string]*list.List
	fileUsers                        map[string]int
	cooldown                         map[string]time.Time
	waitingCooldown                  map[string]*list.List
	effective, redirects             map[string]string
	pending                          map[string]*list.Element
	jobs, origins                    map[string]int
	active                           int
	limits                           policy.Limits
	high                             map[string]bool
	order                            uint64
	changed                          chan struct{}
}

func newScheduler() *scheduler {
	return &scheduler{
		localVerify: make(chan struct{}, localVerifyLimit),
		limits:      policy.Preset(""), high: make(map[string]bool), changed: make(chan struct{}),
		pending:            make(map[string]*list.Element),
		jobs:               make(map[string]int),
		origins:            make(map[string]int),
		blocked:            make(map[string]*list.List),
		waitingOriginFiles: make(map[string]*list.List),
		fileUsers:          make(map[string]int),
		cooldown:           make(map[string]time.Time),
		waitingCooldown:    make(map[string]*list.List),
		effective:          make(map[string]string),
		redirects:          make(map[string]string),
	}
}

func (s *scheduler) do(ctx context.Context, job, origin string, run func()) {
	if release := s.acquire(ctx, job, origin, nil); release != nil {
		defer release()
		if ctx.Err() == nil {
			run()
		}
	}
}

// A probe reserves file capacity atomically with HTTP admission so a live
// 200 response never waits behind jobs that still need the HTTP slots.
func (s *scheduler) acquire(ctx context.Context, job, origin string, files chan struct{}) func() {
	if ctx.Err() != nil {
		return nil
	}
	task := &attempt{origin: origin, files: files, granted: make(chan struct{})}
	s.mu.Lock()
	var g *readyJob
	if entry := s.pending[job]; entry != nil {
		g = entry.Value.(*readyJob)
	} else {
		g = &readyJob{id: job}
	}
	g.attempts = append(g.attempts, task)
	if len(g.attempts) == 1 {
		s.queue(g)
	}
	s.dispatch()
	s.mu.Unlock()
	select {
	case <-task.granted:
	case <-ctx.Done():
		s.mu.Lock()
		for i, t := range g.attempts {
			if t == task {
				if i == 0 {
					s.unlink(g)
				}
				g.attempts = append(g.attempts[:i], g.attempts[i+1:]...)
				if i == 0 {
					s.queue(g)
					// This group may already have been promoted, without
					// consuming the capacity that woke it.
					s.wakeOrigin(origin)
					s.wakeOriginFile(origin)
				}
				s.dispatch()
				s.mu.Unlock()
				return nil
			}
		}
		s.mu.Unlock()
	}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		decrement(s.jobs, job)
		decrement(s.origins, origin)
		s.active--
		// Promote origin waiters before re-queuing the job that just ran.
		// Otherwise a simultaneous job/origin limit can starve its peers.
		s.wakeOrigin(origin)
		if entry := s.pending[job]; entry != nil {
			group := entry.Value.(*readyJob)
			if group.queue == &s.waitingJobs {
				s.unlink(group)
				s.queue(group)
			}
		}
		s.dispatch()
	}
}

func (s *scheduler) unlink(g *readyJob) {
	g.queue.Remove(s.pending[g.id])
	delete(s.pending, g.id)
	origin := g.attempts[0].origin
	if g.queue.Len() == 0 && g.queue == s.waitingOriginFiles[origin] {
		delete(s.waitingOriginFiles, origin)
	}
	if g.queue.Len() == 0 && g.queue == s.blocked[origin] {
		delete(s.blocked, origin)
	}
}

// A successful probe pins the route for this transfer, even if another
// job at the same entry is subsequently redirected to a different CDN.
func (s *scheduler) route(job, entry, finalURL string) func() {
	u, err := policy.Parse(finalURL)
	if err != nil {
		return func() {}
	}
	origin, _ := policy.Origin(u)
	s.mu.Lock()
	s.effective[job] = origin
	s.rememberRedirect(entry, origin)
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		delete(s.effective, job)
		s.mu.Unlock()
	}
}

// Keep bounded hints for new probes. Active jobs have their own route.
func (s *scheduler) rememberRedirect(entry, origin string) {
	if entry == origin {
		delete(s.redirects, entry)
		return
	}
	if len(s.redirects) >= 1024 && s.redirects[entry] == "" {
		for key := range s.redirects {
			delete(s.redirects, key)
			break
		}
	}
	s.redirects[entry] = origin
}

func (s *scheduler) cooling(job, entry string) string {
	if len(s.cooldown) == 0 {
		return ""
	}
	now := time.Now()
	if now.Before(s.cooldown[entry]) {
		return entry
	}
	origin := s.effective[job]
	if origin == "" {
		origin = s.redirects[entry]
	}
	if now.Before(s.cooldown[origin]) {
		return origin
	}
	return ""
}

func (s *scheduler) saturated(origin string) bool {
	return origin != "" && s.origins[origin] >= s.limits.Origin
}

func (s *scheduler) queue(g *readyJob) {
	if len(g.attempts) == 0 {
		return
	}
	t := g.attempts[0]
	cooling := s.cooling(g.id, t.origin)
	switch {
	case s.jobs[g.id] >= s.limits.Job:
		g.queue = &s.waitingJobs
	case cooling != "":
		if s.waitingCooldown[cooling] == nil {
			s.waitingCooldown[cooling] = new(list.List)
		}
		g.queue = s.waitingCooldown[cooling]
	case t.files != nil && s.fileUsers[t.origin] >= s.limits.Origin:
		// One saturated origin must leave room for other origins even
		// when all its range workers are waiting for the same cooldown.
		if s.waitingOriginFiles[t.origin] == nil {
			s.waitingOriginFiles[t.origin] = new(list.List)
		}
		g.queue = s.waitingOriginFiles[t.origin]
	case s.saturated(t.origin):
		if s.blocked[t.origin] == nil {
			s.blocked[t.origin] = new(list.List)
		}
		g.queue = s.blocked[t.origin]
	case t.files != nil && len(t.files) >= min(s.limits.Global, cap(t.files)):
		g.queue = &s.waitingFiles
	default:
		g.queue = &s.ready
	}
	s.order++
	g.order = s.order
	// Each list is FIFO within a priority tier, including origin and file
	// waiters. A dispatched job rejoins at the tail of its own tier.
	if s.high[g.id] {
		for el := g.queue.Front(); el != nil; el = el.Next() {
			if !s.high[el.Value.(*readyJob).id] {
				s.pending[g.id] = g.queue.InsertBefore(g, el)
				return
			}
		}
	}
	s.pending[g.id] = g.queue.PushBack(g)
}

func (s *scheduler) wakeOrigin(origin string) {
	if s.saturated(origin) {
		return
	}
	q := s.blocked[origin]
	for n := s.limits.Origin - s.origins[origin]; n > 0 && q != nil && q.Len() > 0; {
		g := q.Front().Value.(*readyJob)
		s.unlink(g)
		s.queue(g)
		if g.queue == &s.ready {
			n--
		}
	}
}

func (s *scheduler) wakeOriginFile(origin string) {
	if q := s.waitingOriginFiles[origin]; q != nil && s.fileUsers[origin] < s.limits.Origin {
		g := q.Front().Value.(*readyJob)
		s.unlink(g)
		s.queue(g)
	}
}

func (s *scheduler) releaseFile(files chan struct{}, origin string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	<-files
	if origin != "" {
		decrement(s.fileUsers, origin)
	}
	// Give existing global file waiters priority over a fresh probe
	// from the origin that just released a slot.
	s.dispatch()
	s.wakeOriginFile(origin)
	s.dispatch()
}

func (s *scheduler) dispatch() {
	for s.active < s.limits.Global {
		// Check file waiters at dispatch time. A promoted probe might have
		// been canceled or become rate limited before it could take a slot.
		if front := s.waitingFiles.Front(); front != nil {
			g := front.Value.(*readyJob)
			files := g.attempts[0].files
			if len(files) < min(s.limits.Global, cap(files)) {
				s.unlink(g)
				s.queue(g)
				if g.queue != &s.ready {
					continue
				}
			}
		}
		if s.ready.Len() == 0 {
			return
		}
		g := s.ready.Front().Value.(*readyJob)
		t := g.attempts[0]
		s.unlink(g)
		if s.cooling(g.id, t.origin) != "" || s.saturated(t.origin) || s.jobs[g.id] >= s.limits.Job || t.files != nil && s.fileUsers[t.origin] >= s.limits.Origin {
			s.queue(g)
			continue
		}
		if t.files != nil {
			if len(t.files) >= s.limits.Global {
				s.queue(g)
				continue
			}
			select {
			case t.files <- struct{}{}:
				if t.origin != "" {
					s.fileUsers[t.origin]++
				}
			default:
				s.queue(g)
				continue
			}
		}
		s.jobs[g.id]++
		s.origins[t.origin]++
		s.active++
		g.attempts = g.attempts[1:]
		s.queue(g)
		close(t.granted)
	}
}

// Compute jitter once per failure. Publish a 429 deadline before giving
// up the HTTP slot, even if this job has exhausted its retry budget.
func (s *scheduler) retryAt(origin string, f *fetch.Failure, attempt int) time.Time {
	if f == nil || !f.Retry && !f.RateLimited {
		return time.Time{}
	}
	until := time.Now().Add(fetch.Backoff(attempt, f.After))
	if !f.RateLimited {
		return until
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	deadline := s.limitUntil(origin, until)
	if cdn := f.EffectiveOrigin; cdn != "" && cdn != origin {
		s.rememberRedirect(origin, cdn)
		if joined := s.limitUntil(cdn, until); joined.After(deadline) {
			deadline = joined
		}
	}
	return deadline
}

func (s *scheduler) limitUntil(origin string, until time.Time) time.Time {
	if !until.After(s.cooldown[origin]) {
		return s.cooldown[origin]
	}
	s.cooldown[origin] = until
	time.AfterFunc(time.Until(until), func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.cooldown[origin] == until {
			delete(s.cooldown, origin)
			// One CDN can block multiple entry origins. Recheck both
			// deadlines as well as capacity when promoting its waiters.
			q := s.waitingCooldown[origin]
			delete(s.waitingCooldown, origin)
			for q != nil && q.Len() > 0 {
				g := q.Front().Value.(*readyJob)
				s.unlink(g)
				s.queue(g)
			}
			s.dispatch()
		}
	})
	return until
}

func decrement(counts map[string]int, key string) {
	if counts[key]--; counts[key] == 0 {
		delete(counts, key)
	}
}

func (s *scheduler) priority(id string, high bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if high == s.high[id] {
		return
	}
	if high {
		s.high[id] = true
	} else {
		delete(s.high, id)
	}
	if el := s.pending[id]; el != nil {
		g := el.Value.(*readyJob)
		s.unlink(g)
		s.queue(g)
		s.dispatch()
	}
}

func (s *scheduler) configure(limits policy.Limits) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if limits == s.limits {
		return
	}
	s.limits = limits
	close(s.changed)
	s.changed = make(chan struct{})
	// Reclassify every waiter, including origins whose last active request
	// may be stalled. Preserve FIFO order across the change.
	groups := make([]*readyJob, 0, len(s.pending))
	for _, el := range s.pending {
		g := el.Value.(*readyJob)
		groups = append(groups, g)
		s.unlink(g)
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i].order < groups[j].order })
	for _, g := range groups {
		s.queue(g)
	}
	s.dispatch()
}

func (s *scheduler) window() (int, <-chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.limits.Job, s.changed
}
