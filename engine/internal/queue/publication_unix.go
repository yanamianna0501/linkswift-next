//go:build linux || darwin || dragonfly || freebsd || netbsd || openbsd

package queue

import (
	"errors"
	"syscall"
	"unsafe"
)

func unsupportedLink(err error) bool {
	return errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.EPERM)
}

func renameAtExclusive(trap uintptr, atCwd int, flag uintptr, src, dst string) error {
	from, err := syscall.BytePtrFromString(src)
	if err != nil {
		return err
	}
	to, err := syscall.BytePtrFromString(dst)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(trap, uintptr(atCwd), uintptr(unsafe.Pointer(from)),
		uintptr(atCwd), uintptr(unsafe.Pointer(to)), flag, 0)
	if errno != 0 {
		return errno
	}
	return nil
}
