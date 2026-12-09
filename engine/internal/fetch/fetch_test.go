package fetch

import (
	"math"
	"net/http"
	"testing"
	"time"
)

func TestChunkBounds(t *testing.T) {
	for _, tc := range []struct{ size, count, start, end int64 }{
		{0, 0, 0, 0},
		{1, 1, 0, 0},
		{ChunkSize - 1, 1, 0, ChunkSize - 2},
		{ChunkSize, 1, 0, ChunkSize - 1},
		{ChunkSize + 1, 2, ChunkSize, ChunkSize},
		{2 * ChunkSize, 2, ChunkSize, 2*ChunkSize - 1},
		{math.MaxInt64, (math.MaxInt64-1)/ChunkSize + 1, math.MaxInt64 / ChunkSize * ChunkSize, math.MaxInt64 - 1},
	} {
		if count := Count(tc.size); count != tc.count {
			t.Fatalf("Count(%d) = %d, want %d", tc.size, count, tc.count)
		}
		if tc.count != 0 {
			start, end := Bounds(tc.count-1, tc.size)
			if start != tc.start || end != tc.end {
				t.Errorf("last chunk for %d is %d-%d, want %d-%d", tc.size, start, end, tc.start, tc.end)
			}
		}
	}
}

func TestBackoff(t *testing.T) {
	for attempt := 1; attempt <= Attempts; attempt++ {
		base := 250 * time.Millisecond << (attempt - 1)
		delay := Backoff(attempt, 0)
		if delay < base || delay >= base+base/2 {
			t.Errorf("attempt %d delay %s outside jitter window", attempt, delay)
		}
	}
	if delay := Backoff(12, 0); delay != 8*time.Second {
		t.Errorf("capped exponential backoff = %s", delay)
	}
	if delay := Backoff(1, retryAfter("10")); delay != 10*time.Second {
		t.Errorf("Retry-After override = %s", delay)
	}
	if delay := retryAfter(time.Now().Add(time.Minute).UTC().Format(http.TimeFormat)); delay < 58*time.Second {
		t.Errorf("HTTP-date Retry-After = %s", delay)
	}
}
