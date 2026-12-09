//go:build integration && !darwin && !linux

package integration

import (
	"os"
	"testing"
)

func assertSparsePart(t *testing.T, _, _ string) {
	t.Helper()
	t.Log("checking on-disk sparse allocation requires Linux or macOS")
}

func processResidentPeak(t *testing.T, _ *os.ProcessState) int64 {
	t.Helper()
	t.Fatal("peak resident memory is unavailable")
	return 0
}
