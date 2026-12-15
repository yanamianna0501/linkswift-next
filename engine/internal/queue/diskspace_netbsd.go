package queue

import (
	"syscall"
	"unsafe"
)

func freeBytes(dir string) (uint64, error) {
	path, err := syscall.BytePtrFromString(dir)
	if err != nil {
		return 0, err
	}
	// NetBSD exposes statvfs1 through syscall, without a Go statvfs type.
	// The four native unsigned longs precede the 64-bit block counters.
	var stat struct {
		flags, bsize, frsize, iosize uintptr
		blocks, free, available      uint64
		rest                         [4096]byte
	}
	const wait = 1
	_, _, errno := syscall.Syscall(syscall.SYS_STATVFS1, uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&stat)), wait)
	if errno != 0 {
		return 0, errno
	}
	return stat.available * uint64(stat.frsize), nil
}
