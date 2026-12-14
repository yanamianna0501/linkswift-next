package queue

import (
	"context"
	"os"
	"path/filepath"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

// Exercise individual stages without an earlier probe or hash pipeline.
func (e *Engine) retry(ctx context.Context, id, origin string, run func() *fetch.Failure) *fetch.Failure {
	return e.retryStream(ctx, id, origin, nil, false, run)
}

func (e *Engine) publish(ctx context.Context, j *job, digest string) *fetch.Failure {
	part, err := e.partPath(&j.record, false)
	if err != nil {
		return fetch.Fault("IO")
	}
	file, err := openPart(j.record.SaveDir, part, true)
	if err != nil {
		return fetch.Fault("IO")
	}
	defer file.Close()
	before, err := file.Stat()
	if err != nil {
		return fetch.Fault("IO")
	}
	actual, err := verify.SHA256(ctx, file, before.Size())
	if err != nil || actual != digest {
		return fetch.Fault("IO")
	}
	return e.publishVerified(ctx, j, digest, file, before)
}

func (e *Engine) publishCandidate(record *checkpoint.Record, part, dst string) error {
	info, err := os.Lstat(part)
	if err != nil {
		return err
	}
	p, err := pinPublication(record.SaveDir, part, filepath.Dir(dst), info)
	if err != nil {
		return err
	}
	defer p.close()
	return p.commit(e.ctx, e, record, dst)
}
