package queue

import (
	"context"
	"errors"
	"io/fs"
	"path/filepath"
	"runtime"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/policy"
	"github.com/linkswift/linkswift-next/engine/internal/reveal"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

func (e *Engine) Config() ipc.EngineConfig {
	e.configMu.Lock()
	defer e.configMu.Unlock()
	return e.config
}

func (e *Engine) SetConfig(p ipc.EngineConfigPatch) (ipc.EngineConfig, error) {
	if !p.Valid() {
		return ipc.EngineConfig{}, ipc.ErrInvalidEnvelope
	}
	e.configMu.Lock()
	defer e.configMu.Unlock()
	c := p.Apply(e.config)
	saveErr := e.saveConfig(c)
	if saveErr != nil {
		if !errors.Is(saveErr, checkpoint.ErrReplaced) {
			return e.config, saveErr
		}
		// The replace succeeded. If readback also fails, the just-written
		// config is still the last known visible version.
		if landed, err := e.store.LoadConfig(); err == nil {
			c = landed
		} else {
			saveErr = errors.Join(saveErr, err)
		}
	}
	if err := policy.Configure(e.client, c); err != nil {
		return e.config, errors.Join(saveErr, err)
	}
	e.slots.configure(policy.Preset(c.ConcurrencyPreset))
	e.config = c
	return c, saveErr
}

func (e *Engine) command(ctx context.Context, req ipc.Request, reply *ipc.Reply) bool {
	switch req.Op {
	case "get_info":
		reply.Info = &ipc.EngineInfo{
			EngineVersion: e.version, ProtocolVersion: ipc.Version, Platform: runtime.GOOS, Arch: runtime.GOARCH,
			Capabilities: append([]string{"get_info", "get_config", "set_config", "reveal_in_folder", "set_priority", "pause_all", "clear_history", "pick_directory", "mirrors", "conflictPolicy", "socks5"}, verify.Algorithms()...),
			Config:       e.Config(),
		}
	case "get_config":
		c := e.Config()
		reply.Config = &c
	case "set_config":
		if req.Config == nil || !req.Config.Valid() {
			reply.Error = "INVALID"
			break
		}
		c, err := e.SetConfig(*req.Config)
		if err != nil {
			reply.Error = fetch.LocalError(err).Code
			break
		}
		reply.Config = &c
	case "pause_all":
		n, err := e.pauseAll(ctx)
		if err != nil {
			reply.Error = fetch.LocalError(err).Code
			break
		}
		reply.Affected = &n
	case "clear_history":
		n, err := e.pruneCount(0)
		if err != nil {
			reply.Error = fetch.LocalError(err).Code
			break
		}
		reply.Cleared = &n
	default:
		return false
	}
	return true
}

// Signal every run before waiting for any checkpoint sync.
func (e *Engine) pauseAll(ctx context.Context) (int64, error) {
	e.mu.Lock()
	jobs := make([]*job, 0, len(e.jobs))
	for _, j := range e.jobs {
		jobs = append(jobs, j)
	}
	e.mu.Unlock()
	var runs []*runResult
	for _, j := range jobs {
		j.mu.Lock()
		switch j.record.Phase {
		case "queued", "probing", "downloading", "verifying":
			if !j.finishing && j.result != nil && j.stop == "" && j.record.PublishName == "" {
				j.stop = "paused"
				j.cancel()
				runs = append(runs, j.result)
			}
		}
		j.mu.Unlock()
	}
	var n int64
	for _, run := range runs {
		select {
		case <-ctx.Done():
			return n, ctx.Err()
		case <-run.done:
			if run.err != nil {
				return n, run.err
			}
			if run.snapshot.Phase == "paused" {
				n++
			}
		}
	}
	return n, nil
}

func (e *Engine) setPriority(j *job, priority ipc.JobPriority) string {
	if !priority.Valid() {
		return "INVALID"
	}
	r := j.record
	r.Priority = priority
	if err := e.persist(j, &r, nil); err != nil {
		return fetch.LocalError(err).Code
	}
	j.record.Priority, j.record.SequenceEnd = priority, r.SequenceEnd
	if j.result != nil {
		e.slots.priority(r.Spec.JobID, priority == ipc.High)
	}
	if err := e.emit(j, true); err != nil {
		return fetch.LocalError(err).Code
	}
	return ""
}

// Only the queue can resolve a job ID to its durable publication name.
// Never accept a destination from the reveal request.
func (e *Engine) reveal(ctx context.Context, j *job) (*string, string) {
	r := j.record
	if !r.Published || r.Phase != "completed" || !ipc.ValidBasename(r.PublishName) {
		return nil, "CONFLICT"
	}
	j.mu.Unlock()
	defer j.mu.Lock()
	dir, err := destinationDir(r.SaveDir, r.Spec.RelativePath, false)
	path := filepath.Join(dir, r.PublishName)
	if err == nil {
		err = reveal.Show(ctx, path, e.revealRunner)
	}
	if errors.Is(err, fs.ErrNotExist) {
		return nil, "NOT_FOUND"
	}
	if err != nil {
		return nil, fetch.LocalError(err).Code
	}
	return &path, ""
}
