//go:build integration

package integration

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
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

func TestResumeWithoutExpectedHash(t *testing.T) {
	const chunk = 4 * MiB
	data := bytes.Repeat([]byte{0x52}, 2*chunk+17)
	data[chunk] = 0x21
	f := fixture{ID: "resume", Name: "resume.bin", Size: strconv.Itoa(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256(data))}
	for _, mode := range []string{"tamper", "replace", "legacy"} {
		t.Run(mode, func(t *testing.T) {
			var resume atomic.Bool
			var requests [3]atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("If-Range") != "" {
					var start, end int
					if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &start, &end); err != nil || start < 0 || end >= len(data) {
						w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
						return
					}
					if resume.Load() {
						for i := start / chunk; i <= end/chunk; i++ {
							requests[i].Add(1)
						}
					} else if start == chunk {
						// Leave a gap between a complete chunk and the short tail.
						<-r.Context().Done()
						return
					}
				}
				w.Header().Set("ETag", `"stable"`)
				http.ServeContent(w, r, f.Name, time.Time{}, bytes.NewReader(data))
			}))
			t.Cleanup(server.Close)
			state, output := t.TempDir(), t.TempDir()
			h := startHost(t, state, output)
			id := uuid()
			h.request(t, "submit", map[string]any{
				"spec": map[string]any{"jobId": id, "provider": "mockdrive", "fileId": f.ID,
					"fileName": f.Name, "expectedBytes": f.Size, "expectedSha256": nil},
				"source": at(server.URL),
			})
			eventually(t, "first and last chunks committed", func() bool {
				return h.get(t, id).CommittedBytes == strconv.Itoa(chunk+17)
			})
			h.request(t, "pause", map[string]any{"jobId": id})
			h.wait(t, id, "paused")
			if err := h.input.Close(); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-h.done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("host did not stop")
			}

			part := findPart(t, id, output)
			name := filepath.Join(state, id+".json")
			raw, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			var record map[string]json.RawMessage
			if err := json.Unmarshal(raw, &record); err != nil || record["ChunkDigests"] == nil {
				t.Fatal("missing persisted digests", err)
			}
			if mode == "legacy" {
				delete(record, "ChunkDigests")
				raw, err = json.Marshal(record)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(name, raw, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "replace" {
				if err := os.Remove(part); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(part, make([]byte, len(data)), 0600); err != nil {
					t.Fatal(err)
				}
			} else {
				file, err := os.OpenFile(part, os.O_WRONLY, 0)
				if err != nil {
					t.Fatal(err)
				}
				_, err = file.WriteAt([]byte{0}, chunk-1)
				if closeErr := file.Close(); err != nil || closeErr != nil {
					t.Fatal(err, closeErr)
				}
			}

			resume.Store(true)
			h = startHost(t, state, output)
			h.request(t, "resume", map[string]any{"jobId": id, "source": at(server.URL)})
			assertPublished(t, output, f, h.wait(t, id, "completed"))
			for i := range requests {
				want := int32(1)
				if mode == "tamper" && i == 2 {
					want = 0
				}
				if got := requests[i].Load(); got != want {
					t.Errorf("chunk %d fetched %d times, want %d", i, got, want)
				}
			}
			assertMissing(t, part)
		})
	}
}

func TestTransferEndpointFailover(t *testing.T) {
	data := []byte("mirror content")
	f := fixture{ID: "mirror", Name: "mirror.bin", Size: strconv.Itoa(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256(data))}
	for _, status := range []int{404, 416, 206, 503} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			var primary, probe, transfer atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/primary" && r.Header.Get("If-Range") != "" {
					primary.Add(1)
					if status == 206 {
						w.Header().Set("Content-Range", "bytes 1-2/14")
					}
					w.WriteHeader(status)
					return
				}
				if r.URL.Path == "/backup" {
					if r.Header.Get("If-Range") == "" {
						probe.Add(1)
					} else {
						transfer.Add(1)
					}
				}
				w.Header().Set("ETag", `"stable"`)
				http.ServeContent(w, r, f.Name, time.Time{}, bytes.NewReader(data))
			}))
			t.Cleanup(server.Close)
			dir := t.TempDir()
			h := startHost(t, t.TempDir(), dir)
			id := submitOptions(t, h, f, server.URL+"/primary", []string{server.URL + "/backup"}, "rename", hash{"sha256", f.SHA256})
			assertPublished(t, dir, f, h.wait(t, id, "completed"))
			if primary.Load() != 1 || probe.Load() != 1 || transfer.Load() != 1 {
				t.Fatal("expected a single rotation with a fresh probe", primary.Load(), probe.Load(), transfer.Load())
			}
		})
	}
}
