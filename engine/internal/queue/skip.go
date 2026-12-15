package queue

import (
	"context"
	"os"
	"path/filepath"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

// A miss leaves the destination untouched. The regular publication path
// uses exclusive names for both rename and a missed skip.
func (e *Engine) skipExisting(ctx context.Context, j *job, size int64) (bool, *fetch.Failure) {
	spec := j.record.Spec
	dir, err := destinationDir(j.record.SaveDir, spec.RelativePath, false)
	if err != nil {
		return false, nil
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false, nil
	}
	defer root.Close()
	before, err := root.Lstat(spec.FileName)
	if err != nil || !before.Mode().IsRegular() || size >= 0 && before.Size() != size {
		return false, nil
	}
	file, err := root.Open(spec.FileName)
	if err != nil {
		return false, nil
	}
	defer file.Close()
	if matchIdentity(before, file.Stat) != nil {
		return false, nil
	}
	pipeline := verify.StartHash(ctx, file, spec.ExpectedHash)
	defer pipeline.Close()
	digest, err := pipeline.Finish(before.Size())
	if ctx.Err() != nil {
		return true, nil
	}
	if err != nil || spec.ExpectedSHA256 != nil && digest != *spec.ExpectedSHA256 {
		return false, nil
	}
	if matchIdentity(before, file.Stat) != nil || matchIdentity(before, func() (os.FileInfo, error) { return os.Lstat(filepath.Join(dir, spec.FileName)) }) != nil {
		return false, nil
	}

	j.lockWriter()
	defer j.mu.Unlock()
	if ctx.Err() != nil || j.stop != "" {
		return true, nil
	}
	r := j.record
	clearRecord(&r)
	r.Size, r.Mode, r.Phase, r.Error = before.Size(), "stream", "completed", ""
	r.Digest, r.PublishName = digest, spec.FileName
	r.SkippedExisting, r.Published, r.FinishedAt = true, true, finishTime()
	j.finishing = true
	defer func() { j.finishing = false }()
	if err := e.persist(j, &r, nil); err != nil {
		return true, fetch.Fault("IO")
	}
	j.record = r
	j.resetProgress()
	j.bytes = r.Size
	_ = j.disk(func() error { return e.removePart(&r) })
	if err := e.emit(j, true); err != nil {
		return true, fetch.Fault("IO")
	}
	return true, nil
}
