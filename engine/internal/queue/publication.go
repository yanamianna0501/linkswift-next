package queue

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
)

func (e *Engine) publishCandidate(record *checkpoint.Record, part, dst string) error {
	link := e.linkFile
	if link == nil {
		link = func(src, dst string) error { return linkUnder(record.SaveDir, src, dst) }
	}
	err := link(part, dst)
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
	if err := e.save(record, nil); err != nil {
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

// Root.Link was added in Go 1.25. Keep the Go 1.24 minimum while using
// handle-relative publication on toolchains that support it.
func linkUnder(dir, part, dst string) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	linker, ok := any(root).(interface{ Link(string, string) error })
	if !ok {
		return os.Link(part, dst)
	}
	from, err := filepath.Rel(dir, part)
	if err != nil {
		return err
	}
	to, err := filepath.Rel(dir, dst)
	if err != nil {
		return err
	}
	return linker.Link(from, to)
}
