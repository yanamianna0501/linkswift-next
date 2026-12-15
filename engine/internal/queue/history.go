package queue

import (
	"errors"
	"sort"
	"time"
)

// Only completed and canceled jobs are disposable. Failed jobs can resume.
const historyLimit = 1024

func (e *Engine) remember(j *job) {
	if !j.record.Published && j.record.Phase != "canceled" {
		return
	}
	j.attempts, j.inFlight, j.record.Bitmap = nil, nil, nil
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
		id := e.history[0]
		j := e.jobs[id]
		e.mu.Unlock()
		j.mu.Lock()
		// Keep the entry visible while deletion is pending. Lazy reads
		// wait on the same writer token and cannot resurrect a deleted record.
		if err := j.disk(func() error { return e.store.Delete(id) }); err != nil {
			j.mu.Unlock()
			return count, err
		}
		j.pruned = true
		count++
		e.mu.Lock()
		e.history = e.history[1:]
		delete(e.jobs, id)
		for s := range e.sessions {
			delete(s.jobs, id)
		}
		e.mu.Unlock()
		j.mu.Unlock()
	}
}

func finishTime() int64 { return time.Now().UnixNano() }
