package queue

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
)

// Keep both parent directory handles open across collision search, intent
// persistence and publication. Never re-resolve an absolute destination
// in the link/rename syscall.
type publication struct {
	root                *os.Root
	src, dst, file      *os.File
	dir, part, from, to string
	verified            os.FileInfo
}

func pinPublication(dir, part, dst string, verified os.FileInfo) (*publication, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	p := &publication{root: root, dir: dir, part: part, verified: verified}
	p.from, err = filepath.Rel(dir, filepath.Dir(part))
	if err == nil {
		p.to, err = filepath.Rel(dir, dst)
	}
	if err == nil {
		p.src, err = root.Open(p.from)
	}
	if err == nil {
		p.dst, err = root.Open(p.to)
	}
	if err == nil {
		err = p.check()
	}
	if err != nil {
		p.close()
		return nil, err
	}
	return p, nil
}

func (p *publication) close() {
	if p.src != nil {
		p.src.Close()
	}
	if p.dst != nil {
		p.dst.Close()
	}
	p.root.Close()
}

func (p *publication) check() error {
	root, err := p.root.Stat(".")
	if err != nil {
		return err
	}
	current, err := os.Lstat(p.dir)
	if err != nil || !safeDir(current) || !os.SameFile(root, current) {
		return errors.New("download root changed")
	}
	for _, parent := range []struct {
		rel  string
		file *os.File
	}{{p.from, p.src}, {p.to, p.dst}} {
		var path string
		var entry os.FileInfo
		for _, part := range strings.Split(parent.rel, string(filepath.Separator)) {
			path = filepath.Join(path, part)
			entry, err = p.root.Lstat(path)
			if err != nil || !safeDir(entry) {
				return errors.New("unsafe publication directory")
			}
		}
		opened, err := parent.file.Stat()
		if err != nil || !os.SameFile(opened, entry) {
			return errors.New("publication directory changed")
		}
	}
	return nil
}

func (p *publication) checkSource() error {
	if err := p.check(); err != nil {
		return err
	}
	info, err := p.root.Lstat(filepath.Join(p.from, filepath.Base(p.part)))
	if err != nil {
		return err
	}
	if !unchangedSource(p.verified, info) {
		return errors.New("staging file metadata changed")
	}
	return compareIdentity(p.verified, info)
}

func (p *publication) checkTarget(name string) error {
	if err := p.check(); err != nil {
		return err
	}
	return matchIdentity(p.verified, func() (os.FileInfo, error) { return p.root.Lstat(filepath.Join(p.to, name)) })
}

func (p *publication) commit(ctx context.Context, e *Engine, record *checkpoint.Record, dst string) error {
	name := filepath.Base(dst)
	// Check the actual pinned destination, including collision names. Repeat
	// after the fallback intent write, which can block on disk.
	check := func() error {
		if err := e.checkTarget(filepath.Join(p.dir, p.to), name); err != nil {
			return err
		}
		return p.checkSource()
	}
	if err := check(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if record.MovePending {
		// An overwrite intent is already durable before replacing the entry.
		if err := p.replace(name); err != nil {
			return err
		}
		return p.checkTarget(name)
	}
	var err error
	if e.linkFile != nil {
		err = e.linkFile(p.part, dst)
	} else {
		err = p.link(name)
	}
	if err == nil {
		return p.checkTarget(name)
	}
	if errors.Is(err, fs.ErrExist) || (!errors.Is(err, errors.ErrUnsupported) && !unsupportedLink(err)) {
		return err
	}
	if _, err := p.root.Lstat(filepath.Join(p.to, name)); !errors.Is(err, fs.ErrNotExist) {
		if err == nil {
			return fs.ErrExist
		}
		return err
	}
	intent := *record
	intent.MovePending = true
	if err := e.save(&intent, nil); err != nil {
		return err
	}
	*record = intent
	if err := check(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := p.move(name); err != nil {
		return err
	}
	return p.checkTarget(name)
}

func syncPublication(part, dir string, moved bool) error {
	if err := checkpoint.SyncDir(dir); err != nil {
		return err
	}
	if moved {
		// A rename changes both directories.
		return checkpoint.SyncDir(filepath.Dir(part))
	}
	return nil
}
