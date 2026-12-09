//go:build integration

package integration

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
)

func TestETagReprobeReplacesPreviouslyCommittedData(t *testing.T) {
	const size = 8*MiB + 1
	before, after := make([]byte, size), bytes.Repeat([]byte{0x51}, size)
	rotate := make(chan struct{})
	var changed atomic.Bool
	var newProbes, newChunks atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var first, last int
		if n, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &first, &last); err != nil || n != 2 ||
			first < 0 || last < first || last >= size {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		if first == 8*MiB && !changed.Load() {
			select {
			case <-rotate:
			case <-r.Context().Done():
				return
			}
		}
		full, etag := before, `"first"`
		if changed.Load() {
			full, etag = after, `"second"`
		}
		w.Header().Set("ETag", etag)
		if first == 0 && last == 0 {
			if etag == `"second"` {
				newProbes.Add(1)
			}
		} else if r.Header.Get("If-Range") != etag {
			w.WriteHeader(http.StatusOK)
			return
		} else if etag == `"second"` {
			newChunks.Add(1)
		}
		w.Header().Set("Content-Length", strconv.Itoa(last-first+1))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", first, last, size))
		w.WriteHeader(http.StatusPartialContent)
		w.Write(full[first : last+1])
	}))
	t.Cleanup(func() {
		server.CloseClientConnections()
		server.Close()
	})
	output := t.TempDir()
	h := startHost(t, t.TempDir(), output)
	f := fixture{ID: "generation", Name: "generation.bin", Size: strconv.Itoa(size), SHA256: fmt.Sprintf("%x", sha256.Sum256(after))}
	id := h.submit(t, f, at(server.URL))
	eventually(t, "committed bytes from first representation", func() bool {
		return h.get(t, id).CommittedBytes == strconv.Itoa(8*MiB)
	})
	changed.Store(true)
	close(rotate)
	assertPublished(t, output, f, h.wait(t, id, "completed"))
	if probes, chunks := newProbes.Load(), newChunks.Load(); probes != 1 || chunks != 3 {
		t.Fatalf("wanted one new probe and three new chunks, got %d and %d", probes, chunks)
	}
}
