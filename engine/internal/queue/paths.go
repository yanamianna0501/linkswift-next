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

const partsDirectory = ipc.PartsDirectory

var errReserved = errors.New("destination overlaps engine data")

type protectedDir struct {
	path string
	info os.FileInfo
}

func protectDir(path string) (protectedDir, error) {
	path, err := filepath.EvalSymlinks(filepath.Clean(path))
	if err != nil {
		return protectedDir{}, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return protectedDir{}, err
	}
	return protectedDir{path, info}, nil
}

// Each custom save root has its own staging tree. Reserve the component at
// any depth, including when a caller selects an ancestor as the save root.
func inStaging(path string) bool {
	for component := range strings.SplitSeq(filepath.ToSlash(path), "/") {
		if strings.EqualFold(component, partsDirectory) {
			return true
		}
	}
	return false
}

func (e *Engine) checkSpec(root string, spec ipc.Spec) error {
	relative := strings.ReplaceAll(spec.RelativePath, `\`, "/")
	return e.checkTarget(filepath.Join(root, relative), spec.FileName)
}

func (e *Engine) checkTarget(dir, name string) error {
	if err := e.checkDestination(dir); err != nil {
		return err
	}
	if strings.EqualFold(name, partsDirectory) {
		return errReserved
	}
	target := filepath.Join(dir, name)
	info, err := os.Lstat(target)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errReserved
	}
	if info.IsDir() {
		// A file target must not name a protected directory or its ancestor.
		if !safeDir(info) {
			return errReserved
		}
		resolved, err := filepath.EvalSymlinks(target)
		if err != nil {
			return err
		}
		for _, root := range []protectedDir{e.stateRoot, e.stagingRoot} {
			rel, err := filepath.Rel(resolved, root.path)
			if os.SameFile(info, root.info) || err == nil && filepath.IsLocal(rel) {
				return errReserved
			}
		}
	}
	return nil
}

// Resolve the deepest existing ancestor before creating any missing directories.
// Compare filesystem identities too, covering case aliases and renamed roots.
func (e *Engine) checkDestination(path string) error {
	path = filepath.Clean(path)
	if inStaging(path) {
		return errReserved
	}
	for {
		_, err := os.Lstat(path)
		if err == nil {
			break
		}
		if !errors.Is(err, fs.ErrNotExist) || filepath.Dir(path) == path {
			return err
		}
		path = filepath.Dir(path)
	}
	path, err := filepath.EvalSymlinks(path)
	if err != nil {
		return err
	}
	for {
		if strings.EqualFold(filepath.Base(path), partsDirectory) || path == e.stateRoot.path || path == e.stagingRoot.path {
			return errReserved
		}
		info, err := os.Stat(path)
		if err != nil {
			return err
		}
		if os.SameFile(info, e.stateRoot.info) || os.SameFile(info, e.stagingRoot.info) {
			return errReserved
		}
		parent := filepath.Dir(path)
		if parent == path {
			return nil
		}
		path = parent
	}
}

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
	if !safeDir(info) {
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
		created := false
		if create {
			err := tree.Mkdir(relative, 0700)
			created = err == nil
			if err != nil && !errors.Is(err, fs.ErrExist) {
				return "", err
			}
		}
		entry, err := tree.Lstat(relative)
		if err != nil {
			return "", err
		}
		if !safeDir(entry) {
			return "", errors.New("invalid download subdirectory")
		}
		if created {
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
		if !ipc.ValidRelativePath(relative) {
			return "", errors.New("destination overlaps the staging directory")
		}
	}
	return checkedSubdirs(root, parts, create)
}

func (e *Engine) stagingDir(root string, create bool) (string, error) {
	if err := e.checkDestination(root); err != nil {
		return "", err
	}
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

func (e *Engine) recoverPublication(ctx context.Context, record *checkpoint.Record) (bool, error) {
	published, err := e.checkPublication(ctx, record)
	if err != nil {
		return false, err
	}
	if published {
		return true, nil
	}
	// An interrupted intent may precede link creation. Only keep a
	// private part whose content still matches the verified digest.
	part, err := e.partPath(record, false)
	if err == nil {
		var file *os.File
		file, err = openPart(record.SaveDir, part, true)
		if err == nil {
			matches, verifyErr := matchesPart(ctx, file, part, record)
			if verifyErr != nil || matches {
				return false, verifyErr
			}
		}
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, errSharedPart) {
		return false, err
	}
	// The user may have renamed the other link. Retire our name durably
	// before clearing intent. No file is open during removal on Windows.
	if err := e.removePart(record); err != nil {
		return false, err
	}
	record.ClearChunks()
	return false, nil
}

func matchesPart(ctx context.Context, file *os.File, path string, r *checkpoint.Record) (bool, error) {
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() != r.Size {
		return false, err
	}
	digest, err := verify.SHA256(ctx, file, r.Size)
	if err != nil || digest != r.Digest {
		return false, err
	}
	if err := matchIdentity(info, func() (os.FileInfo, error) { return os.Lstat(path) }); err != nil {
		return false, err
	}
	if err := checkPrivateFile(info, file); err != nil {
		return false, err
	}
	return true, nil
}

func (e *Engine) checkPublication(ctx context.Context, record *checkpoint.Record) (bool, error) {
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
		// If the source still exists, the move never happened.
		if _, err := os.Lstat(part); !errors.Is(err, fs.ErrNotExist) {
			return false, err
		}
	} else if linked, err := verify.Linked(part, dst); err != nil || !linked {
		return false, err
	}
	target, err := os.Lstat(dst)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	pins, err := pinPublication(record.SaveDir, part, dir, target)
	if err != nil {
		return false, err
	}
	defer pins.close()
	matches, err := verify.MatchesFile(ctx, dst, record.Size, record.Digest)
	if err != nil || !matches {
		return false, err
	}
	if err := e.syncPublication(part, dir, record.MovePending); err != nil {
		return false, err
	}
	if err := pins.checkTarget(record.PublishName); err != nil {
		return false, err
	}
	return true, ctx.Err()
}
