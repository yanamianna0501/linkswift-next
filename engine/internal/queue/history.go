package queue

import (
	"errors"
	"slices"
	"sort"
	"time"
)

// Only completed and canceled jobs are disposable. Failed jobs can resume.
const historyLimit = 1024

func (e *Engine) remember(j *job) {
	if !j.record.Published && j.record.Phase != "canceled" {
		return
	}
	j.attempts, j.inFlight = nil, nil
	j.record.ClearChunks()
	e.mu.Lock()
	defer e.mu.Unlock()
	e.history = append(e.history, j.record.Spec.JobID)
	if e.accepting && len(e.history) > historyLimit && !e.pruning {
		e.pruning = true
		e.wg.Add(1)
		go func() {
			defer e.wg.Done()
			for {
				err := e.prune(historyLimit)
				e.mu.Lock()
				if err != nil || len(e.history) <= historyLimit {
					e.pruning = false
					e.historyErr = err
					e.mu.Unlock()
					return
				}
				e.mu.Unlock()
			}
		}()
	}
}

func (e *Engine) restoreHistory() {
	sort.SliceStable(e.history, func(i, k int) bool {
		return e.jobs[e.history[i]].record.FinishedAt < e.jobs[e.history[k]].record.FinishedAt
	})
	e.historyErr = e.prune(historyLimit)
}

// PruneHistory removes old terminal checkpoints and subscriptions, never
// downloads or resumable jobs. Pass zero to clear all finished history.
func (e *Engine) PruneHistory(keep int) error {
	e.mu.Lock()
	if keep < 0 || e.ctx.Err() != nil {
		e.mu.Unlock()
		return errors.New("invalid history cleanup")
	}
	e.wg.Add(1)
	e.mu.Unlock()
	defer e.wg.Done()
	return e.prune(keep)
}

func (e *Engine) prune(keep int) error {
	_, err := e.pruneCount(keep)
	return err
}

func (e *Engine) pruneCount(keep int) (int64, error) {
	var count int64
	e.pruneMu.Lock()
	defer e.pruneMu.Unlock()
	for {
		e.mu.Lock()
		if len(e.history) <= keep {
			e.mu.Unlock()
			return count, nil
		}
		n := min(historyLimit, len(e.history)-keep)
		ids := e.history[:n] // Only appenders can run while we hold pruneMu.
		jobs := make([]*job, n)
		for i, id := range ids {
			jobs[i] = e.jobs[id]
		}
		e.mu.Unlock()

		// Reserve each writer without holding the registry or another job
		// lock. Lazy sequence reservations must not recreate a deleted file.
		done := make(chan struct{})
		for _, j := range jobs {
			j.lockWriter()
			j.writing = done
			j.mu.Unlock()
		}
		removed, err := e.store.DeleteBatch(ids)
		for i, j := range jobs {
			j.mu.Lock()
			j.pruned = removed[ids[i]]
			j.writing = nil
			j.mu.Unlock()
		}

		e.mu.Lock()
		for id := range removed {
			delete(e.jobs, id)
			for s := range e.sessions {
				delete(s.jobs, id)
			}
		}
		// pruneMu protects the prefix. New completions may have appended
		// to the tail during I/O, so compact only the attempted entries.
		if len(removed) == n {
			clear(e.history[:n])
			e.history = e.history[n:]
		} else {
			kept := slices.DeleteFunc(e.history[:n], func(id string) bool { return removed[id] })
			e.history = append(kept, e.history[n:]...)
		}
		e.mu.Unlock()
		close(done)
		count += int64(len(removed))
		if err != nil {
			return count, err
		}
	}
}

func finishTime() int64 { return time.Now().UnixNano() }
