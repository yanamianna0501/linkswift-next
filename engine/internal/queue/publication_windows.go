package queue

import (
	"errors"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

func unsupportedLink(err error) bool {
	const (
		invalidFunction  syscall.Errno = 1
		notSameDevice    syscall.Errno = 17
		notSupported     syscall.Errno = 50
		invalidParameter syscall.Errno = 87
	)
	return errors.Is(err, invalidFunction) || errors.Is(err, notSameDevice) ||
		errors.Is(err, notSupported) || errors.Is(err, invalidParameter) ||
		errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.EPERM)
}

var moveFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("MoveFileExW")

func moveExclusive(src, dst string) error {
	from, err := movePath(src)
	if err != nil {
		return err
	}
	to, err := movePath(dst)
	if err != nil {
		return err
	}
	// Omit MOVEFILE_REPLACE_EXISTING and MOVEFILE_COPY_ALLOWED.
	const writeThrough = 8
	result, _, err := moveFileEx.Call(uintptr(unsafe.Pointer(from)), uintptr(unsafe.Pointer(to)), writeThrough)
	if result == 0 {
		return err
	}
	return nil
}

func movePath(path string) (*uint16, error) {
	path = filepath.Clean(path)
	if len(path) >= 248 && !strings.HasPrefix(path, `\\?\`) {
		if share, ok := strings.CutPrefix(path, `\\`); ok {
			path = `\\?\UNC\` + share
		} else {
			path = `\\?\` + path
		}
	}
	return syscall.UTF16PtrFromString(path)
}
