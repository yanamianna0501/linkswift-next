package checkpoint

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockDirectory(dir string) (*os.File, error) {
	file, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	var position syscall.Overlapped
	const exclusive, noWait = 2, 1
	result, _, err := lockFileEx.Call(file.Fd(), exclusive|noWait, 0, 1, 0, uintptr(unsafe.Pointer(&position)))
	if result == 0 {
		file.Close()
		return nil, err
	}
	return file, nil
}

// Windows does not expose fsync for directory handles through os.File.
func SyncDir(string) error { return nil }

// Windows has no portable directory fsync. Request write-through replacement
// after flushing the temp file. Crash guarantees still depend on the filesystem
// and on the underlying storage honoring flushes.
var moveFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("MoveFileExW")

func replaceFile(src, dst string) error {
	const replaceExisting = 1
	return moveFile(src, dst, replaceExisting)
}

// MoveExclusive never overwrites a concurrent destination or copies across volumes.
func MoveExclusive(src, dst string) error { return moveFile(src, dst, 0) }

func moveFile(src, dst string, flags uintptr) error {
	from, err := movePath(src)
	if err != nil {
		return err
	}
	to, err := movePath(dst)
	if err != nil {
		return err
	}
	const writeThrough = 8
	ok, _, err := moveFileEx.Call(uintptr(unsafe.Pointer(from)), uintptr(unsafe.Pointer(to)), flags|writeThrough)
	if ok == 0 {
		return err
	}
	return nil
}

func movePath(path string) (*uint16, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if len(path) >= 248 && !strings.HasPrefix(path, `\\?\`) {
		if share, ok := strings.CutPrefix(path, `\\`); ok {
			path = `\\?\UNC\` + share
		} else {
			path = `\\?\` + path
		}
	}
	return syscall.UTF16PtrFromString(path)
}
