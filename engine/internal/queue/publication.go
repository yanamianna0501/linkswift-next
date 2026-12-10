package queue

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
)

func (e *Engine) publishCandidate(record *checkpoint.Record, part, dst string) error {
	err := e.linkFile(part, dst)
	if err == nil || errors.Is(err, fs.ErrExist) ||
		(!errors.Is(err, errors.ErrUnsupported) && !unsupportedLink(err)) {
		return err
	}

	// Some filesystems report unsupported links even for an occupied name.
	if _, err := os.Lstat(dst); !errors.Is(err, fs.ErrNotExist) {
		if err == nil {
			return fs.ErrExist
		}
		return err
	}
	record.MovePending = true
	if err := e.store.Save(record, nil); err != nil {
		return err
	}
	// The move must still reject collisions that race with Lstat.
	return moveExclusive(part, dst)
}

func syncPublication(part, dir string, moved bool) error {
	if err := checkpoint.SyncDir(dir); err != nil {
		return err
	}
	if moved {
		// An exclusive rename changes both directories.
		return checkpoint.SyncDir(filepath.Dir(part))
	}
	return nil
}
