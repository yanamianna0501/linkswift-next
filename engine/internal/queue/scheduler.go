package queue

import (
	"container/list"
	"context"
	"sync"

	"github.com/linkswift/linkswift-next/engine/internal/policy"
)

const (
	globalLimit = 16
	jobLimit    = 4
)

type attempt struct {
	ctx    context.Context
	origin string
	run    func()
	done   chan struct{}
}

type readyJob struct {
	id       string
	attempts []*attempt
}

// scheduler grants a slot for one attempt and releases it before waking the
// caller. A retry can therefore wait outside all three concurrency limits.
type scheduler struct {
	mu      sync.Mutex
	ready   list.List
	pending map[string]*list.Element
	jobs    map[string]int
	origins map[string]int
	active  int
}

func newScheduler() *scheduler {
	return &scheduler{
		pending: make(map[string]*list.Element),
		jobs:    make(map[string]int),
		origins: make(map[string]int),
	}
}

func (s *scheduler) do(ctx context.Context, job, origin string, run func()) {
	task := &attempt{ctx: ctx, origin: origin, run: run, done: make(chan struct{})}
	s.mu.Lock()
	entry := s.pending[job]
	if entry == nil {
		entry = s.ready.PushBack(&readyJob{id: job})
		s.pending[job] = entry
	}
	group := entry.Value.(*readyJob)
	group.attempts = append(group.attempts, task)
	s.dispatch()
	s.mu.Unlock()

	select {
	case <-task.done:
		return
	case <-ctx.Done():
	}
	s.mu.Lock()
	if entry = s.pending[job]; entry != nil {
		group = entry.Value.(*readyJob)
		for index, pending := range group.attempts {
			if pending == task {
				s.remove(entry, index)
				close(task.done)
				break
			}
		}
	}
	s.dispatch()
	s.mu.Unlock()
	<-task.done // A caller may close or truncate a file only once its attempt drains.
}

func (s *scheduler) remove(entry *list.Element, index int) {
	job := entry.Value.(*readyJob)
	copy(job.attempts[index:], job.attempts[index+1:])
	job.attempts[len(job.attempts)-1] = nil
	job.attempts = job.attempts[:len(job.attempts)-1]
	if len(job.attempts) == 0 {
		delete(s.pending, job.id)
		s.ready.Remove(entry)
	}
}

func (s *scheduler) dispatch() {
	for skipped := 0; s.active < globalLimit && skipped < s.ready.Len(); {
		entry := s.ready.Front()
		group := entry.Value.(*readyJob)
		task := group.attempts[0]
		switch {
		case task.ctx.Err() != nil:
			s.remove(entry, 0)
			close(task.done)
			skipped = 0
		case s.jobs[group.id] >= jobLimit || task.origin != "" && s.origins[task.origin] >= policy.PerOrigin:
			s.ready.MoveToBack(entry)
			skipped++
		default:
			s.ready.MoveToBack(entry)
			s.remove(entry, 0)
			s.jobs[group.id]++
			s.origins[task.origin]++
			s.active++
			skipped = 0
			go s.run(group.id, task)
		}
	}
}

func decrement(counts map[string]int, key string) {
	if counts[key]--; counts[key] == 0 {
		delete(counts, key)
	}
}

func (s *scheduler) run(job string, task *attempt) {
	if task.ctx.Err() == nil {
		task.run()
	}
	s.mu.Lock()
	decrement(s.jobs, job)
	decrement(s.origins, task.origin)
	s.active--
	s.dispatch()
	close(task.done)
	s.mu.Unlock()
}
