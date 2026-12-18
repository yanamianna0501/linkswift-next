package queue

import (
	"context"
	"os"
	"path/filepath"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

type verifiedExisting struct {
	info         os.FileInfo
	path, digest string
}

// A miss leaves the destination untouched. The regular publication path
// uses exclusive names for both rename and a missed skip.
func (e *Engine) verifyExisting(ctx context.Context, j *job) *verifiedExisting {
	spec := j.record.Spec
	dir, err := destinationDir(j.record.SaveDir, spec.RelativePath, false)
	if err != nil {
		return nil
	}
	// A missing or wrong-sized file needs no disk reader. Avoid holding
	// an open root while queued, then check the entry again under the root.
	path := filepath.Join(dir, spec.FileName)
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() || spec.ExpectedBytes != nil && before.Size() != int64(*spec.ExpectedBytes) {
		return nil
	}
	select {
	case e.slots.localVerify <- struct{}{}:
		defer func() { <-e.slots.localVerify }()
	case <-ctx.Done():
		return nil
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil
	}
	defer root.Close()
	if matchIdentity(before, func() (os.FileInfo, error) { return root.Lstat(spec.FileName) }) != nil {
		return nil
	}
	file, err := root.Open(spec.FileName)
	if err != nil {
		return nil
	}
	defer file.Close()
	if matchIdentity(before, file.Stat) != nil {
		return nil
	}
	pipeline := verify.StartHash(ctx, file, spec.ExpectedHash)
	defer pipeline.Close()
	digest, err := pipeline.Finish(before.Size())
	if err != nil || spec.ExpectedSHA256 != nil && digest != *spec.ExpectedSHA256 {
		return nil
	}
	if matchIdentity(before, file.Stat) != nil {
		return nil
	}
	return &verifiedExisting{before, path, digest}
}

// With no expected size or hash, wait for a successful probe to establish
// the size. Check the path again in case it changed while we were waiting.
func (e *Engine) skipExisting(ctx context.Context, j *job, candidate *verifiedExisting) (bool, *fetch.Failure) {
	if matchIdentity(candidate.info, func() (os.FileInfo, error) { return os.Lstat(candidate.path) }) != nil {
		return false, nil
	}

	j.lockWriter()
	defer j.mu.Unlock()
	if ctx.Err() != nil || j.stop != "" {
		return true, nil
	}
	r := j.record
	clearRecord(&r)
	r.Size, r.Mode, r.Phase, r.Error = candidate.info.Size(), "stream", "completed", ""
	r.Digest, r.PublishName = candidate.digest, r.Spec.FileName
	r.SkippedExisting, r.Published, r.FinishedAt = true, true, finishTime()
	j.finishing = true
	defer func() { j.finishing = false }()
	if err := e.persist(j, &r, nil); err != nil {
		return true, fetch.LocalError(err)
	}
	j.record = r
	j.resetProgress()
	j.bytes = r.Size
	_ = j.disk(func() error { return e.removePart(&r) })
	if err := e.emit(j, true); err != nil {
		return true, fetch.LocalError(err)
	}
	return true, nil
}
