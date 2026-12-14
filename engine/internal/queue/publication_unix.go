//go:build linux || darwin || dragonfly || freebsd || netbsd || openbsd

package queue

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

func unsupportedLink(err error) bool {
	return errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.EPERM)
}

func safeDir(info os.FileInfo) bool { return info.IsDir() && info.Mode()&os.ModeSymlink == 0 }

func (p *publication) link(name string) error {
	return p.linkAt(filepath.Base(p.part), name)
}

func (p *publication) move(name string) error {
	return moveAt(p.src.Fd(), p.dst.Fd(), filepath.Base(p.part), name)
}

func relativeOp(trap, srcDir, dstDir, flag uintptr, src, dst string) error {
	from, err := syscall.BytePtrFromString(src)
	if err != nil {
		return err
	}
	to, err := syscall.BytePtrFromString(dst)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(trap, srcDir, uintptr(unsafe.Pointer(from)),
		dstDir, uintptr(unsafe.Pointer(to)), flag, 0)
	if errno != 0 {
		return errno
	}
	return nil
}
