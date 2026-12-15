package queue

import (
	"time"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
)

// Keep the bitmap and IPC pages in 4 MiB units, even when a single HTTP
// request covers several adjacent missing chunks.
const maxRangeChunks = (64 << 20) / fetch.ChunkSize

type rangeWindow struct {
	limit      int
	ceiling    int
	rate       float64 // smoothed bytes/s per request, excluding scheduler wait
	latency    time.Duration
	slow, good int
	cooldown   time.Time
}

func (w *rangeWindow) maximum() int {
	if w.ceiling == 0 {
		return jobLimit
	}
	return w.ceiling
}

func (w *rangeWindow) reduce() {
	w.limit = max(1, w.limit/2)
	w.good, w.slow = 0, 0
}

func (w *rangeWindow) retry(f *fetch.Failure, due time.Time) {
	w.reduce()
	// Retry-After and 429 apply to fresh work for this job as well.
	if (f.RateLimited || f.After > 0) && due.After(w.cooldown) {
		w.cooldown = due
	}
}

func (w *rangeWindow) observe(bytes int64, elapsed, latency time.Duration) {
	if bytes < fetch.ChunkSize || elapsed <= 0 {
		return // A short tail is not representative.
	}
	rate := float64(bytes) / elapsed.Seconds()
	if w.rate == 0 {
		w.rate, w.latency = rate, latency
	}
	// A slow link alone benefits from parallelism. Back off when response
	// times spike and throughput falls together, or headers repeatedly stall.
	congested := latency > time.Second ||
		(latency > max(250*time.Millisecond, 2*w.latency) && rate < w.rate/2)
	w.rate = (3*w.rate + rate) / 4
	w.latency += (latency - w.latency) / 4
	if congested {
		w.good = 0
		w.slow++
		if w.slow >= 2 {
			w.reduce()
		}
		return
	}
	w.slow = 0
	w.good++
	if w.limit < w.maximum() && w.good >= w.maximum() {
		w.limit++
		w.good = 0
	}
}

// Target roughly one second per request, retaining enough work for two
// parallel waves. Probe at 4 MiB and return to small requests under pressure.
func (w *rangeWindow) width(unclaimed int64) int64 {
	if w.limit < w.maximum() || w.good < w.maximum() {
		return 1
	}
	capacity := min(maxRangeChunks, unclaimed/int64(2*w.maximum()))
	width := int64(1)
	for width*2 <= capacity && float64(width*2*fetch.ChunkSize) <= w.rate {
		width *= 2
	}
	return width
}
