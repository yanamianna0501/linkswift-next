//go:build unix

package queue

import (
	"os"
	"syscall"
)

func linkCount(_ *os.File, opened os.FileInfo) (uint64, error) {
	return uint64(opened.Sys().(*syscall.Stat_t).Nlink), nil
}
