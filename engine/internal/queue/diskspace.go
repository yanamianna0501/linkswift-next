package queue

import (
	"path/filepath"
	"syscall"
)

var availableBytes = freeBytes

func checkSpace(part string, size, allocated int64) error {
	if size < 0 {
		return nil
	}
	free, err := availableBytes(filepath.Dir(part))
	if err != nil {
		return err
	}
	const margin = 4 << 20
	if free < uint64(max(0, size-allocated))+margin {
		return syscall.ENOSPC
	}
	return nil
}
