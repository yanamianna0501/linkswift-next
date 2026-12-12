package queue

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/linkswift/linkswift-next/engine/internal/checkpoint"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
	"github.com/linkswift/linkswift-next/engine/internal/verify"
)

const partsDirectory = ".linkswift-parts"

func resolveSaveDir(dir string) (string, error) {
	if !filepath.IsAbs(dir) || !ipc.ValidSaveDir(dir) {
		return "", errors.New("invalid download directory")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	dir, err := filepath.EvalSymlinks(dir)
	if err == nil && !ipc.ValidSaveDir(dir) {
		err = errors.New("invalid resolved download directory")
	}
	return dir, err
}

// checkedSubdirs walks each component so staging and final subdirectories
// cannot redirect downloads through a symlink or Windows junction.
func checkedSubdirs(root string, parts []string, create bool) (string, error) {
	info, err := os.Lstat(root)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("invalid download directory")
	}
	tree, err := os.OpenRoot(root)
	if err != nil {
		return "", err
	}
	defer tree.Close()
	opened, err := tree.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		return "", errors.New("download directory changed")
	}
	var relative string
	for _, part := range parts {
		if !ipc.ValidBasename(part) {
			return "", errors.New("invalid download subdirectory")
		}
		relative = filepath.Join(relative, part)
		if create {
			if err := tree.Mkdir(relative, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
				return "", err
			}
		}
		entry, err := tree.Lstat(relative)
		if err != nil {
			return "", err
		}
		if !entry.IsDir() {
			return "", errors.New("invalid download subdirectory")
		}
		if create {
			if err := checkpoint.SyncDir(root); err != nil {
				return "", err
			}
		}
		root = filepath.Join(root, part)
	}
	return root, nil
}

func destinationDir(root, relative string, create bool) (string, error) {
	var parts []string
	if relative != "" {
		parts = strings.Split(strings.ReplaceAll(relative, `\`, "/"), "/")
		if strings.EqualFold(parts[0], partsDirectory) {
			return "", errors.New("destination overlaps the staging directory")
		}
	}
	return checkedSubdirs(root, parts, create)
}

func (e *Engine) stagingDir(root string, create bool) (string, error) {
	return checkedSubdirs(root, []string{partsDirectory, e.stateKey}, create)
}

func (e *Engine) partPath(record *checkpoint.Record, create bool) (string, error) {
	staging, err := e.stagingDir(record.SaveDir, create)
	if err != nil {
		return "", err
	}
	return filepath.Join(staging, record.Spec.JobID+".part"), nil
}

func (e *Engine) removePart(record *checkpoint.Record) error {
	part, err := e.partPath(record, false)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return checkpoint.RemovePart(record.SaveDir, part)
}

func (e *Engine) recoverPublication(record *checkpoint.Record) (bool, error) {
	if _, err := checkedSubdirs(record.SaveDir, nil, false); err != nil {
		return false, err
	}
	part, err := e.partPath(record, false)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	dir, err := destinationDir(record.SaveDir, record.Spec.RelativePath, false)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	dst := filepath.Join(dir, record.PublishName)
	if record.MovePending {
		// If the source still exists, the exclusive move never happened.
		if _, err := os.Lstat(part); !errors.Is(err, fs.ErrNotExist) {
			return false, err
		}
		matches, err := verify.MatchesFile(context.Background(), dst, record.Size, record.Digest)
		if err != nil || !matches {
			return false, err
		}
	} else if linked, err := verify.Linked(part, dst); err != nil || !linked {
		return false, err
	}
	return true, e.syncPublication(part, dir, record.MovePending)
}
