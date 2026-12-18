//go:build unix

package queue

import (
	"os"
	"syscall"
)

func allocatedBytes(info os.FileInfo, trusted int64) int64 {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Blocks <= 0 {
		return 0
	}
	// st_blocks uses 512-byte units even on volumes with larger blocks.
	return min(trusted, max(0, int64(stat.Blocks)*512))
}
