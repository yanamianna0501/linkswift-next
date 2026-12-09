//go:build integration

package integration

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestRestartResumesCommittedChunks(t *testing.T) {
	d := startDrive(t, 8)
	f := d.fixture(t, "medium32")
	state, download := t.TempDir(), t.TempDir()
	custom := filepath.Join(t.TempDir(), "new-download-directory")
	dest := filepath.Join(custom, "Course", "Week1")
	h := startHost(t, state, download)
	s := at(d.url(f.ID, "slow") + "&ticket=checkpoint-url-secret")
	s.Headers = [][2]string{{"authorization", "Bearer checkpoint-header-secret"}, {"referer", d.Origin + "/checkpoint-referer-secret"}}
	s.Cookies = []cookie{{Name: "checkpoint-cookie", Value: "checkpoint-cookie-secret"}}

	defaultFile := d.fixture(t, "tiny")
	defaultID := h.submitTo(t, defaultFile, at(d.url(defaultFile.ID, "expired")), "", "Other")
	h.wait(t, defaultID, "needs_source")
	id := h.submitTo(t, f, s, custom, "Course/Week1")
	h.request(t, "subscribe", map[string]any{"jobId": id, "afterSeq": "0"})
	h.wait(t, id, "downloading")
	part := findPart(t, id, filepath.Join(custom, ".linkswift-parts"))
	if part == "" {
		t.Fatal("no part file during range transfer")
	}
	assertSparsePart(t, part, f.Size)
	assertMissing(t, filepath.Join(dest, f.Name))
	assertMissing(t, filepath.Join(download, f.Name))

	var before snapshot
	eventually(t, "partially committed range job", func() bool {
		before = h.get(t, id)
		return before.Phase == "downloading" && before.CommittedBytes != "0" && before.CommittedBytes != f.Size
	})
	first := h.request(t, "chunks", map[string]any{"jobId": id, "from": 0, "limit": 2})
	if len(first.Chunks) != 2 || first.Next == nil || *first.Next != 2 || first.Chunks[0].Index != 0 ||
		first.Chunks[0].Start != "0" || first.Chunks[0].End != "4194303" || first.Chunks[1].Index != 1 {
		t.Fatalf("unexpected chunk pagination: %+v", first)
	}
	if err := h.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-h.done:
	case <-time.After(5 * time.Second):
		t.Fatal("killed host did not exit")
	}
	assertRedacted(t, h.wire.Bytes(), []byte(h.log.String()), state)

	beforeBytes, _ := strconv.ParseInt(before.CommittedBytes, 10, 64)
	assertProgressEvents(t, h, id)
	previousRequests := len(d.records(t).forFile(f.ID, "slow"))
	newDefault := t.TempDir()
	restarted := startHost(t, state, newDefault)
	restored := restarted.get(t, id)
	restoredBytes, err := strconv.ParseInt(restored.CommittedBytes, 10, 64)
	beforeSeq, _ := strconv.ParseInt(before.Seq, 10, 64)
	restoredSeq, seqErr := strconv.ParseInt(restored.Seq, 10, 64)
	if err != nil || seqErr != nil || restoredSeq <= beforeSeq || restoredBytes < beforeBytes ||
		restored.CommittedBytes == f.Size || restored.Phase != "needs_source" {
		t.Fatalf("unexpected restored state: %+v, last observed %+v", restored, before)
	}
	resolvedCustom, err := filepath.EvalSymlinks(custom)
	if err != nil || restored.SaveDir != resolvedCustom || restored.RelativePath != "Course/Week1" {
		t.Fatalf("custom destination was not restored: %+v, %v", restored, err)
	}
	if count := len(d.records(t).forFile(f.ID, "slow")); count != previousRequests {
		t.Fatalf("restarted host accessed old source before resume (%d -> %d requests)", previousRequests, count)
	}
	restoredPage := restarted.request(t, "chunks", map[string]any{"jobId": id, "from": 0, "limit": 256})
	committed := map[string]bool{}
	for _, chunk := range restoredPage.Chunks {
		if chunk.State == "committed" {
			committed[fmt.Sprintf("bytes=%s-%s", chunk.Start, chunk.End)] = true
		}
	}
	if len(committed) == 0 || len(committed) >= len(restoredPage.Chunks) {
		t.Fatalf("checkpoint did not restore a partial bitmap: %+v", restoredPage.Chunks)
	}
	restarted.request(t, "resume", map[string]any{
		"jobId": id, "source": at(d.url(f.ID, "range")),
	})
	assertPublished(t, dest, f, restarted.wait(t, id, "completed"))
	resumed := d.records(t).fileBodies(f.ID, "range")
	if len(resumed) != len(restoredPage.Chunks)-len(committed) {
		t.Fatalf("restarted host fetched %d chunks, wanted %d", len(resumed), len(restoredPage.Chunks)-len(committed))
	}
	for _, request := range resumed {
		if committed[request.Headers["range"]] {
			t.Fatalf("restarted host fetched an already committed range %s", request.Headers["range"])
		}
	}
	assertMissing(t, part)
	restarted.request(t, "resume", map[string]any{
		"jobId": defaultID, "source": at(d.url(defaultFile.ID, "range")),
	})
	assertPublished(t, filepath.Join(download, "Other"), defaultFile, restarted.wait(t, defaultID, "completed"))
	assertMissing(t, filepath.Join(newDefault, "Other", defaultFile.Name))
}

func assertProgressEvents(t *testing.T, h *host, id string) {
	t.Helper()
	var last int64
	for _, event := range h.events {
		seq, err := strconv.ParseInt(event.Seq, 10, 64)
		if err != nil || seq <= last || event.JobID != id {
			t.Fatalf("unexpected progress event: %+v (previous seq %d)", event, last)
		}
		last = seq
	}
	if last == 0 {
		t.Fatal("subscription did not yield any progress events")
	}
}

func assertRedacted(t *testing.T, wire, stderr []byte, state string) {
	t.Helper()
	check := func(artifact string, contents []byte) {
		t.Helper()
		for _, marker := range []string{"checkpoint-url-secret", "checkpoint-header-secret", "checkpoint-referer-secret", "checkpoint-cookie-secret"} {
			if bytes.Contains(contents, []byte(marker)) {
				t.Errorf("%s contains a source credential", artifact)
			}
		}
	}
	check("native frames", wire)
	check("stderr", stderr)
	files := 0
	err := filepath.WalkDir(state, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		contents, err := os.ReadFile(path)
		if err == nil {
			check(path, contents)
			if filepath.Ext(path) == ".json" {
				files++
			}
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if files == 0 {
		t.Fatal("no persisted checkpoint to inspect")
	}
}

func TestPauseAndCancelReleaseFilesAndRequests(t *testing.T) {
	d := startDrive(t, 4)
	f := d.fixture(t, "large")
	state, download := t.TempDir(), t.TempDir()
	h := startHost(t, state, download)
	s := at(d.url(f.ID, "slow"))
	id := h.submit(t, f, s)
	eventually(t, "active download streams", func() bool {
		records := d.records(t)
		return records.Streams.Active > 0 && len(records.fileBodies(f.ID, "slow")) > 0
	})
	h.request(t, "pause", map[string]any{"jobId": id})
	h.wait(t, id, "paused")
	eventually(t, "no active streams after pause", func() bool { return d.records(t).Streams.Active == 0 })
	if findPart(t, id, state, download) == "" {
		t.Fatal("pausing discarded the part file")
	}
	bodyRequests := len(d.records(t).fileBodies(f.ID, "slow"))
	h.request(t, "resume", map[string]any{"jobId": id, "source": s})
	eventually(t, "active download streams after resume", func() bool {
		records := d.records(t)
		return records.Streams.Active > 0 && len(records.fileBodies(f.ID, "slow")) > bodyRequests
	})
	h.request(t, "cancel", map[string]any{"jobId": id})
	h.wait(t, id, "canceled")
	eventually(t, "no active streams or part file after cancel", func() bool {
		return d.records(t).Streams.Active == 0 && findPart(t, id, state, download) == ""
	})
	assertMissing(t, filepath.Join(download, f.Name))
}

func eventually(t *testing.T, description string, realized func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); {
		if realized() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", description)
}
