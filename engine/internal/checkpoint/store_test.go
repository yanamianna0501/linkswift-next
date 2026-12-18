package checkpoint

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/linkswift/linkswift-next/engine/internal/fetch"
	"github.com/linkswift/linkswift-next/engine/internal/ipc"
)

func TestCheckpointReplaysOnlyDurableBitmap(t *testing.T) {
	dir := t.TempDir()
	id := "73bd5e0d-b095-4afd-a46f-2d284f69c6bc"
	store, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if other, err := Open(dir); err == nil {
		other.Close()
		t.Fatal("concurrent writers acquired the state directory")
	}
	part, err := os.OpenFile(filepath.Join(dir, id+".part"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer part.Close()
	r := Record{
		Spec: ipc.Spec{JobID: id, Provider: "mockdrive", FileName: "本地.bin"},
		Size: 2 * fetch.ChunkSize, Phase: "downloading", Mode: "range", ETag: `"identity"`, SequenceEnd: 10,
	}
	if _, err := part.WriteAt([]byte("known"), fetch.ChunkSize); err != nil {
		t.Fatal(err)
	}
	r.Mark(1)
	if err := store.Save(&r, part); err != nil {
		t.Fatal(err)
	}
	// A crash can leave both uncommitted bytes and an incomplete replacement.
	if _, err := part.WriteAt([]byte("uncommitted"), 0); err != nil {
		t.Fatal(err)
	}
	r.Mark(0)
	if err := os.WriteFile(filepath.Join(dir, ".checkpoint-crash"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	resumed, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer resumed.Close()
	records, err := resumed.Load()
	if err != nil || len(records) != 1 {
		t.Fatalf("recovery = %v, %v", records, err)
	}
	got := records[0]
	if got.Has(0) || !got.Has(1) || got.ETag != r.ETag || got.SequenceEnd != r.SequenceEnd {
		t.Fatalf("incorrect committed state: %+v", got)
	}
}

func TestSaveFailureBoundaries(t *testing.T) {
	for _, step := range []string{"part", "temp", "replace", "directory", "cleanup"} {
		t.Run(step, func(t *testing.T) {
			dir := t.TempDir()
			s, err := Open(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			f, err := os.CreateTemp(dir, "part")
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			r := Record{Spec: ipc.Spec{JobID: "73bd5e0d-b095-4afd-a46f-2d284f69c6bc", FileName: "a"}, Size: 1, Mode: "range", Phase: "downloading", ETag: `"v1"`}
			if err := s.Save(&r, nil); err != nil {
				t.Fatal(err)
			}
			r.Mark(0)
			fault, cleanup := errors.New("fault"), errors.New("cleanup")
			s.syncFile = func(file *os.File) error {
				if step == "part" && file == f || step == "temp" && file != f {
					return fault
				}
				return file.Sync()
			}
			if step == "replace" || step == "cleanup" {
				s.replace = func(string, string) error { return fault }
			}
			if step == "cleanup" {
				s.remove = func(string) error { return cleanup }
			}
			if step == "directory" {
				s.syncDir = func(string) error { return fault }
			}
			if err := s.Save(&r, f); !errors.Is(err, fault) || errors.Is(err, ErrReplaced) != (step == "directory") || (step == "cleanup") != errors.Is(err, cleanup) {
				t.Fatal(err)
			}
			records, err := s.Load()
			if err != nil || len(records) != 1 || records[0].Has(0) != (step == "directory") {
				t.Fatal(records, err)
			}
			temps, err := filepath.Glob(filepath.Join(dir, ".checkpoint-*"))
			if err != nil || (len(temps) > 0) != (step == "cleanup") {
				t.Fatal(temps, err)
			}
		})
	}
}

func TestCorruptRecordsAndStaleTemps(t *testing.T) {
	dir := t.TempDir()
	stale := filepath.Join(dir, ".checkpoint-crash")
	if err := os.WriteFile(stale, nil, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("stale temp left", err)
	}
	r := Record{Spec: ipc.Spec{JobID: "73bd5e0d-b095-4afd-a46f-2d284f69c6bc", FileName: "file"}, Phase: "paused", Mode: "range", Size: 1}
	if err := s.Save(&r, nil); err != nil {
		t.Fatal(err)
	}
	mutations := []func(*Record){
		func(r *Record) { r.Phase, r.Mode = "downloading", "unknown" },
		func(r *Record) { r.Mode = "bogus" }, func(r *Record) { r.Phase = "bogus" },
		func(r *Record) { r.Digest = "bad" }, func(r *Record) { r.Phase = "failed"; r.Error = "bad" },
		func(r *Record) { r.Published = true }, func(r *Record) { r.MovePending = true },
		func(r *Record) { r.Bitmap = []byte{2} }, func(r *Record) { r.Mode = "stream"; r.Mark(0) },
		func(r *Record) { r.Phase = "completed" }, func(r *Record) { r.PublishName = "file" },
	}
	for i, mutate := range mutations {
		bad := r
		bad.Spec.JobID = fmt.Sprintf("%08x-b095-4afd-a46f-2d284f69c6bc", i)
		mutate(&bad)
		if err := s.Save(&bad, nil); err == nil {
			t.Fatal("saved invalid record", bad)
		}
		data, err := json.Marshal(bad)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, bad.Spec.JobID+".json"), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "10000000-b095-4afd-a46f-2d284f69c6bc.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	var invalid []string
	got, err := s.LoadReporting(func(id string, _ error) { invalid = append(invalid, id) })
	if err != nil || len(invalid) != len(mutations)+1 || len(got) != 1 || got[0].Spec != r.Spec {
		t.Fatal(got, invalid, err)
	}
}

func TestVerifyCommittedChunks(t *testing.T) {
	data := bytes.Repeat([]byte{0x73}, int(fetch.ChunkSize)+5)
	first := sha256.Sum256(data[:fetch.ChunkSize])
	tail := sha256.Sum256(data[fetch.ChunkSize:])
	r := Record{Size: int64(len(data))}
	r = r.WithChunks([]Chunk{{1, tail}, {0, first}})
	if !bytes.Equal(r.ChunkDigests, append(first[:], tail[:]...)) {
		t.Fatal("digests not indexed by chunk")
	}
	data[len(data)-1] ^= 1
	valid, trusted, err := r.Verified(t.Context(), bytes.NewReader(data))
	if err != nil || !valid.Has(0) || valid.Has(1) || trusted != fetch.ChunkSize || !bytes.Equal(valid.ChunkDigests[sha256.Size:], make([]byte, sha256.Size)) {
		t.Fatal(valid, trusted, err)
	}
	if !r.Has(1) || !bytes.Equal(r.ChunkDigests[sha256.Size:], tail[:]) {
		t.Fatal("modified live checkpoint")
	}
	if _, _, err := r.Verified(t.Context(), bytes.NewReader(data[:1])); err == nil {
		t.Fatal("ignored read failure")
	}
	r.ChunkDigests = r.ChunkDigests[:sha256.Size]
	valid, trusted, err = r.Verified(t.Context(), bytes.NewReader(data))
	if err != nil || valid.Has(1) || trusted != fetch.ChunkSize {
		t.Fatal("trusted a chunk missing a digest", valid, trusted, err)
	}
	r.ChunkDigests = nil
	valid, trusted, err = r.Verified(t.Context(), nil)
	if err != nil || len(valid.Bitmap) != 0 || trusted != 0 {
		t.Fatal("trusted legacy bitmap", valid, trusted, err)
	}
}

func TestConfigReplaceBoundary(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	c := ipc.EngineConfig{ConcurrencyPreset: ipc.Aggressive}
	fault := errors.New("failed sync")
	s.syncFile = func(*os.File) error { return fault }
	if err := s.SaveConfig(c); !errors.Is(err, fault) || errors.Is(err, ErrReplaced) {
		t.Fatal(err)
	}
	if got, err := s.LoadConfig(); err != nil || got.ConcurrencyPreset != ipc.Balanced {
		t.Fatal(got, err)
	}
	s.syncFile = (*os.File).Sync
	s.syncDir = func(string) error { return fault }
	if err := s.SaveConfig(c); !errors.Is(err, fault) || !errors.Is(err, ErrReplaced) {
		t.Fatal(err)
	}
	if got, err := s.LoadConfig(); err != nil || got != c {
		t.Fatal(got, err)
	}
}

func TestDeleteBatchCoalescesSync(t *testing.T) {
	dir := t.TempDir()
	ids := make([]string, 1024)
	for i := range ids {
		ids[i] = fmt.Sprintf("73bd5e0d-b095-4afd-a46f-%012x", i)
	}
	deletes, syncs := 0, 0
	s := &Store{dir: dir, remove: func(path string) error {
		if path != filepath.Join(dir, ids[deletes]+".json") {
			t.Fatal("unexpected checkpoint", path)
		}
		deletes++
		return nil
	}, syncDir: func(path string) error {
		if path != dir || deletes != len(ids) {
			t.Fatal("premature directory sync", path, deletes)
		}
		syncs++
		return nil
	}}
	if removed, err := s.DeleteBatch(ids); err != nil || len(removed) != len(ids) || syncs != 1 {
		t.Fatal(len(removed), syncs, err)
	}
	if removed, err := s.DeleteBatch(nil); err != nil || len(removed) != 0 || syncs != 1 {
		t.Fatal("empty batch performed I/O", removed, syncs, err)
	}
}

func TestDeleteBatchPartialAndSyncFailures(t *testing.T) {
	const a = "73bd5e0d-b095-4afd-a46f-2d284f69c6bc"
	const b = "73bd5e0d-b095-4afd-a46f-2d284f69c6bd"
	const c = "73bd5e0d-b095-4afd-a46f-2d284f69c6be"
	var syncErr error
	syncs := 0
	s := &Store{dir: t.TempDir(), remove: func(path string) error {
		switch filepath.Base(path) {
		case a + ".json":
			return os.ErrPermission
		case b + ".json":
			return os.ErrNotExist
		case c + ".json":
			return nil
		default:
			t.Fatal("invalid name reached remove", path)
			return nil
		}
	}, syncDir: func(string) error { syncs++; return syncErr }}
	if _, err := s.DeleteBatch([]string{"../config"}); err == nil || syncs != 0 {
		t.Fatal("invalid checkpoint accepted", err)
	}
	removed, err := s.DeleteBatch([]string{a, b, c})
	if !errors.Is(err, os.ErrPermission) || len(removed) != 2 || !removed[b] || !removed[c] || syncs != 1 {
		t.Fatal(removed, err, syncs)
	}
	syncErr = errors.New("directory sync failed")
	removed, err = s.DeleteBatch([]string{a, b, c})
	if !errors.Is(err, syncErr) || !errors.Is(err, os.ErrPermission) || len(removed) != 0 || syncs != 2 {
		t.Fatal(removed, err, syncs)
	}
	syncErr = nil
	if err := s.Delete(b); err != nil || syncs != 3 {
		t.Fatal("missing checkpoint retry skipped sync", err, syncs)
	}
}
