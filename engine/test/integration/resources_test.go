//go:build integration

package integration

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const MiB = 1 << 20

func TestRangeConcurrencyLimits(t *testing.T) {
	state, download := t.TempDir(), t.TempDir()
	h := startHost(t, state, download)
	size := int64(4*4*MiB + 1)
	var zeros [64 << 10]byte
	hash := sha256.New()
	for remaining := size; remaining > 0; remaining -= int64(len(zeros)) {
		_, _ = hash.Write(zeros[:min(remaining, int64(len(zeros)))])
	}
	digest := hex.EncodeToString(hash.Sum(nil))
	etag := `"` + digest + `"`

	gate := make(chan struct{})
	var release sync.Once
	defer release.Do(func() { close(gate) })
	global, origins, jobs := &peakCounter{}, [3]peakCounter{}, [3][3]peakCounter{}
	var jobIDs []string

	for origin := range origins {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			job, err := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/"))
			if err != nil || job < 0 || job >= len(jobs[origin]) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			var first, last int64
			n, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &first, &last)
			if err != nil || n != 2 || first < 0 || last < first || last >= size {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			w.Header().Set("ETag", etag)
			w.Header().Set("Content-Length", strconv.FormatInt(last-first+1, 10))
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", first, last, size))
			if first == 0 && last == 0 {
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(zeros[:1])
				return
			}

			global.enter()
			origins[origin].enter()
			jobs[origin][job].enter()
			complete := false
			defer func() {
				jobs[origin][job].leave()
				origins[origin].leave()
				global.leave()
				// Only the final byte lets the client finish this range and
				// schedule another one. Retire the counters before sending it.
				if complete {
					_, _ = w.Write(zeros[:1])
				}
			}()
			w.WriteHeader(http.StatusPartialContent)
			w.(http.Flusher).Flush()
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
			for remaining := last - first; remaining > 0; remaining -= int64(len(zeros)) {
				if _, err := w.Write(zeros[:min(remaining, int64(len(zeros)))]); err != nil {
					return
				}
			}
			complete = true
		}))
		t.Cleanup(func() {
			server.CloseClientConnections()
			server.Close()
		})
		for job := range jobs[origin] {
			f := fixture{
				ID: fmt.Sprintf("%d-%d", origin, job), Name: fmt.Sprintf("concurrent-%d-%d.bin", origin, job),
				Size: strconv.FormatInt(size, 10), SHA256: digest,
			}
			jobIDs = append(jobIDs, h.submit(t, f, at(server.URL+"/"+strconv.Itoa(job))))
			if origin == 0 && job == 0 {
				eventually(t, "four simultaneous ranges for one job", func() bool { return jobs[0][0].highWater() >= 4 })
				if observed := jobs[0][0].highWater(); observed != 4 {
					t.Errorf("peak concurrency for one job = %d, want 4", observed)
				}
			}
		}
		if origin == 0 {
			eventually(t, "eight simultaneous ranges for one origin", func() bool { return origins[0].highWater() >= 8 })
			if observed := origins[0].highWater(); observed != 8 {
				t.Errorf("peak concurrency for one origin = %d, want 8", observed)
			}
		}
	}

	eventually(t, "16 simultaneous range streams across three origins", func() bool { return global.highWater() >= 16 })
	assertPeaks := func() {
		t.Helper()
		if observed := global.highWater(); observed != 16 {
			t.Errorf("peak global concurrency = %d, want 16", observed)
		}
		for i := range origins {
			if observed := origins[i].highWater(); observed > 8 {
				t.Errorf("peak concurrency for origin %d = %d, limit 8", i, observed)
			}
			for j := range jobs[i] {
				if observed := jobs[i][j].highWater(); observed > 4 {
					t.Errorf("peak concurrency for job %d/%d = %d, limit 4", i, j, observed)
				}
			}
		}
	}
	assertPeaks()

	release.Do(func() { close(gate) })
	for _, id := range jobIDs {
		h.wait(t, id, "completed")
	}
	assertPeaks()
}

type peakCounter struct {
	mu     sync.Mutex
	active int
	peak   int
}

func (c *peakCounter) enter() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.active++
	c.peak = max(c.peak, c.active)
}

func (c *peakCounter) leave() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.active--
}

func (c *peakCounter) highWater() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.peak
}

func TestTransferMemoryIsBounded(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("per-child resident memory accounting requires Linux or macOS")
	}
	d := startDrive(t, 4)
	small := peakTransferRSS(t, d, "medium32")
	large := peakTransferRSS(t, d, "large512")
	t.Logf("peak resident memory: 32 MiB transfer %d KiB, 512 MiB transfer %d KiB, delta %.3f MiB",
		small/1024, large/1024, float64(large-small)/MiB)
	if delta := large - small; delta > 64*MiB {
		t.Fatalf("larger transfer added %d MiB more resident memory, limit 64 MiB", delta/MiB)
	}
}

func peakTransferRSS(t *testing.T, d *drive, name string) int64 {
	t.Helper()
	f := d.fixture(t, name)
	state, download := t.TempDir(), t.TempDir()
	h := startHost(t, state, download)
	started := time.Now()
	id := h.submit(t, f, at(d.url(f.ID, "range")))
	result := h.wait(t, id, "completed")
	elapsed := time.Since(started)
	bodies := d.records(t).fileBodies(f.ID, "range")
	t.Logf("%s: submit to completion %s, %d range requests (excluding probe)", name, elapsed, len(bodies))
	assertPublished(t, download, f, result)
	if err := h.input.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatalf("host shutdown after transfer: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("host did not shut down after transfer")
	}
	peak := processResidentPeak(t, h.cmd.ProcessState)
	if err := os.Remove(filepath.Join(download, f.Name)); err != nil {
		t.Fatal(err)
	}
	return peak
}
