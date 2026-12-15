package queue

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
)

var availableBytes = freeBytes

func checkSpace(part string, size int64) *fetch.Failure {
	if size < 0 {
		return nil
	}
	free, err := availableBytes(filepath.Dir(part))
	if err != nil {
		return fetch.Fault("IO")
	}
	var existing int64
	if info, err := os.Lstat(part); err == nil {
		if info.Mode().IsRegular() {
			existing = info.Size()
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fetch.Fault("IO")
	}
	const margin = 4 << 20
	if free < uint64(max(0, size-existing))+margin {
		return fetch.Fault("DISK_FULL")
	}
	return nil
}
