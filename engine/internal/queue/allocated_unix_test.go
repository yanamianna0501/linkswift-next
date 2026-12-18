//go:build unix

package queue

import (
	"os"
	"syscall"
	"testing"
)

type blockInfo struct {
	os.FileInfo
	stat syscall.Stat_t
}

func (b blockInfo) Sys() any { return &b.stat }

func TestAllocatedBlocks(t *testing.T) {
	info := blockInfo{}
	if n := allocatedBytes(info, 1<<30); n != 0 {
		t.Fatal("credited sparse hole", n)
	}
	info.stat.Blocks = 8
	if n := allocatedBytes(info, 1<<30); n != 4096 {
		t.Fatal("wrong block units", n)
	}
	if n := allocatedBytes(info, 3); n != 3 {
		t.Fatal("credited uncommitted data", n)
	}
}
