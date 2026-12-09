package checkpoint

import (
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
