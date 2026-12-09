//go:build integration && (darwin || linux)

package integration

import (
	"os"
	"runtime"
	"strconv"
	"syscall"
	"testing"
)

func assertSparsePart(t *testing.T, path, expectedSize string) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	blocks := info.Sys().(*syscall.Stat_t).Blocks
	if strconv.FormatInt(info.Size(), 10) != expectedSize || blocks*512 >= info.Size() {
		t.Fatalf("part file is not sparse at the expected length: size=%d, allocated=%d, want size=%s",
			info.Size(), blocks*512, expectedSize)
	}
}

func processResidentPeak(t *testing.T, state *os.ProcessState) int64 {
	t.Helper()
	usage, ok := state.SysUsage().(*syscall.Rusage)
	if !ok || usage.Maxrss <= 0 {
		t.Fatal("native host did not report peak resident memory")
	}
	if runtime.GOOS == "linux" {
		return usage.Maxrss * 1024
	}
	return usage.Maxrss
}
