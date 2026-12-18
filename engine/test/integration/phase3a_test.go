//go:build integration

package integration

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestRedirectedRangeBackoffAndSiblingAdmission(t *testing.T) {
	const chunk = 4 * MiB
	data := bytes.Repeat([]byte("a"), chunk+37)
	data[chunk] = 'b'
	large := fixture{ID: "large", Name: "large.bin", Size: strconv.Itoa(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256(data))}
	small := fixture{ID: "small", Name: "warm.bin", Size: "1", SHA256: fmt.Sprintf("%x", sha256.Sum256(data[:1]))}
	var prefix, tail atomic.Int32
	allow429 := make(chan struct{})
	throttled := make(chan time.Time, 1)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/large" {
			w.Write(data[:1])
			return
		}
		if r.Header.Get("If-Range") != "" {
			switch r.Header.Get("Range") {
			case fmt.Sprintf("bytes=0-%d", chunk-1):
				prefix.Add(1)
			case fmt.Sprintf("bytes=%d-%d", chunk, len(data)-1):
				if tail.Add(1) == 1 {
					select {
					case <-allow429:
					case <-r.Context().Done():
						return
					}
					throttled <- time.Now()
					w.Header().Set("Retry-After", "1")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
			}
		}
		w.Header().Set("ETag", `"stable"`)
		http.ServeContent(w, r, large.Name, time.Time{}, bytes.NewReader(data))
	}))
	t.Cleanup(cdn.Close)
	siblingStart := make(chan time.Time, 1)
	entry := func() string {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/sibling" {
				siblingStart <- time.Now()
			}
			http.Redirect(w, r, cdn.URL+r.URL.Path+"?token=private", http.StatusTemporaryRedirect)
		}))
		t.Cleanup(s.Close)
		return s.URL
	}
	a, b := entry(), entry()
	state, dir := t.TempDir(), t.TempDir()
	h := startHost(t, state, dir)
	warm := h.submit(t, small, at(b+"/warm"))
	assertPublished(t, dir, small, h.wait(t, warm, "completed"))
	id := h.submit(t, large, at(a+"/large"))
	eventually(t, "durable prefix", func() bool { return h.get(t, id).CommittedBytes == strconv.Itoa(chunk) })
	close(allow429)
	eventually(t, "tail backing off", func() bool {
		c := h.request(t, "chunks", map[string]any{"jobId": id, "from": 1, "limit": 1}).Chunks
		return len(c) == 1 && c[0].State == "pending" && c[0].Attempts == 1
	})
	small.Name = "sibling.bin"
	sibling := h.submit(t, small, at(b+"/sibling"))
	assertPublished(t, dir, small, h.wait(t, sibling, "completed"))
	published := h.wait(t, id, "completed")
	if delay := (<-siblingStart).Sub(<-throttled); delay < time.Second {
		t.Fatalf("sibling reached entry after only %v", delay)
	}
	if prefix.Load() != 1 || tail.Load() != 2 {
		t.Fatal("wrong range retries", prefix.Load(), tail.Load())
	}
	if n := h.request(t, "clear_history", map[string]any{}).Cleared; n == nil || *n != 3 {
		t.Fatal("wrong clear count", n)
	}
	for _, job := range []string{warm, id, sibling} {
		assertMissing(t, filepath.Join(state, job+".json"))
	}
	assertPublished(t, dir, large, published)
}

func TestSkipMissIsNotReevaluatedOnProbeRetry(t *testing.T) {
	dir := t.TempDir()
	data := []byte("new")
	f := fixture{ID: "skip", Name: "skip.bin", Size: "3", SHA256: fmt.Sprintf("%x", sha256.Sum256(data))}
	path := filepath.Join(dir, f.Name)
	if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			// A second local hash would now succeed and suppress the retry.
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Error(err)
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Write(data)
	}))
	t.Cleanup(server.Close)
	h := startHost(t, t.TempDir(), dir)
	id := submitOptions(t, h, f, server.URL, nil, "skip", hash{"sha256", f.SHA256})
	s := h.wait(t, id, "completed")
	if calls.Load() != 2 || s.SkippedExisting {
		t.Fatal(calls.Load(), s)
	}
	f.Name = "skip (1).bin"
	assertPublished(t, dir, f, s)
}
