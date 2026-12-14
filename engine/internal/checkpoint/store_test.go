package checkpoint

import (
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
			if err := s.Save(&r, f); !errors.Is(err, fault) || (step == "cleanup") != errors.Is(err, cleanup) {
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
